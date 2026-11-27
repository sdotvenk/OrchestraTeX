use reqwest::header::{CONTENT_TYPE, LOCATION};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;
use url::{Host, Url};

const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const TIMEOUT: Duration = Duration::from_secs(15);

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            let reserved_prefix = matches!(
                (a, b, c),
                (0, _, _) | (100, 64..=127, _) | (192, 0, 0) | (192, 88, 99) | (198, 18..=19, _)
            );
            !reserved_prefix
                && a < 224
                && !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
        }
        IpAddr::V6(ip) => {
            let [first, second, ..] = ip.segments();
            // Restrict connections to public unicast space and exclude tunneling and special uses.
            (0x2000..0x4000).contains(&first)
                && !matches!(
                    (first, second),
                    (0x2001, 0..=0x01ff | 0x0db8) | (0x2002 | 0x3fff, _)
                )
        }
    }
}

async fn image_client(url: &Url) -> Result<reqwest::Client, String> {
    let port = match url.scheme() {
        "http" => 80,
        "https" => 443,
        _ => return Err("Remote images must use HTTP or HTTPS".into()),
    };
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err("Remote images require a standard port and no credentials".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    let client = match url.host() {
        Some(Host::Domain(domain)) => {
            if !domain.trim_end_matches('.').contains('.') {
                return Err("Remote images require a public host".into());
            }
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((domain, port))
                .await
                .map_err(|_| "Could not resolve the image host")?
                .filter(|addr| public_address(addr.ip()))
                .collect();
            if addresses.is_empty() {
                return Err("Remote images require a public host".into());
            }
            // Use the checked addresses for the actual connection, including after redirects.
            client.resolve_to_addrs(domain, &addresses)
        }
        Some(Host::Ipv4(ip)) if public_address(ip.into()) => client,
        Some(Host::Ipv6(ip)) if public_address(ip.into()) => client,
        _ => return Err("Remote images require a public host".into()),
    };
    client
        .build()
        .map_err(|_| "Could not initialize the image request".into())
}

async fn download_image(mut url: Url) -> Result<Vec<u8>, String> {
    for _ in 0..=MAX_REDIRECTS {
        let mut response = image_client(&url)
            .await?
            .get(url.clone())
            .send()
            .await
            .map_err(|_| "Could not download the image")?;

        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("Invalid image redirect")?;
            url = url.join(location).map_err(|_| "Invalid image redirect")?;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!(
                "Image host returned HTTP {}",
                response.status().as_u16()
            ));
        }

        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next());
        if !matches!(
            content_type
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("image/avif" | "image/gif" | "image/jpeg" | "image/png" | "image/webp")
        ) {
            return Err("Unsupported remote image format".into());
        }
        if response
            .content_length()
            .is_some_and(|len| len > MAX_IMAGE_BYTES as u64)
        {
            return Err("Image exceeds 8 MB".into());
        }

        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Could not read the image")?
        {
            if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
                return Err("Image exceeds 8 MB".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        return Ok(bytes);
    }
    Err("Too many image redirects".into())
}

#[tauri::command]
pub async fn load_agent_image(url: String) -> Result<tauri::ipc::Response, String> {
    let url = Url::parse(&url).map_err(|_| "Invalid image URL")?;
    let bytes = tokio::time::timeout(TIMEOUT, download_image(url))
        .await
        .map_err(|_| "Image request timed out")??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_addresses_must_be_public() {
        for address in ["8.8.8.8", "2606:4700::1111"] {
            assert!(public_address(address.parse().unwrap()), "{address}");
        }
        for address in [
            "0.1.2.3",
            "10.0.0.1",
            "100.100.100.200",
            "127.0.0.1",
            "169.254.169.254",
            "192.168.1.1",
            "239.1.1.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
            "2002:7f00:1::1",
        ] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
    }

    #[tokio::test]
    async fn image_client_refuses_local_and_credentialed_urls() {
        for url in [
            "http://127.0.0.1/pic",
            "http://[::1]/pic",
            "http://localhost/pic",
            "http://user:password@example.com/pic",
            "http://example.com:8080/pic",
            "file:///image.png",
        ] {
            assert!(
                image_client(&Url::parse(url).unwrap()).await.is_err(),
                "{url}"
            );
        }
    }
}
