use reqwest::header::LOCATION;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use url::{Host, Url};

const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const TIMEOUT: Duration = Duration::from_secs(15);
const APPROVAL_TTL: Duration = Duration::from_secs(15);
const HOST_ERROR: &str = "Could not reach the image host";

#[derive(Default)]
pub struct ImageApprovals {
    tokens: Mutex<HashMap<uuid::Uuid, (Url, Instant)>>,
    prompt: tokio::sync::Mutex<()>,
}

fn validate_image_url(url: &Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err("Remote images must use HTTPS".into());
    }
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err("Remote images require a standard port and no credentials".into());
    }
    Ok(())
}

async fn confirm(app: &AppHandle, url: &Url, title: &'static str) -> Result<(), String> {
    let app = app.clone();
    let url = url.as_str().to_owned();
    let confirmed = tokio::task::spawn_blocking(move || {
        app.dialog()
            .message(format!("Allow OrchestraTeX to load this image?\n\n{url}"))
            .title(title)
            .buttons(MessageDialogButtons::YesNo)
            .blocking_show()
    })
    .await
    .map_err(|_| "Could not display the image confirmation")?;
    if !confirmed {
        return Err("Image load cancelled".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn authorize_agent_image(
    app: AppHandle,
    approvals: tauri::State<'_, ImageApprovals>,
    url: String,
) -> Result<String, String> {
    let url = Url::parse(&url).map_err(|_| "Invalid image URL")?;
    validate_image_url(&url)?;
    let _prompt = approvals
        .prompt
        .try_lock()
        .map_err(|_| "An image confirmation is already open")?;
    confirm(&app, &url, "Load remote image").await?;
    let mut tokens = approvals.tokens.lock().map_err(|e| e.to_string())?;
    tokens.retain(|_, (_, expires)| *expires > Instant::now());
    let token = uuid::Uuid::new_v4();
    tokens.insert(token, (url, Instant::now() + APPROVAL_TTL));
    Ok(token.to_string())
}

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
    validate_image_url(url)?;
    let port = 443;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    let client = match url.host() {
        Some(Host::Domain(domain)) => {
            if !domain.trim_end_matches('.').contains('.') {
                return Err(HOST_ERROR.into());
            }
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((domain, port))
                .await
                .map_err(|_| HOST_ERROR)?
                .filter(|addr| public_address(addr.ip()))
                .collect();
            if addresses.is_empty() {
                return Err(HOST_ERROR.into());
            }
            // Use the checked addresses for the actual connection, including after redirects.
            client.resolve_to_addrs(domain, &addresses)
        }
        Some(Host::Ipv4(ip)) if public_address(ip.into()) => client,
        Some(Host::Ipv6(ip)) if public_address(ip.into()) => client,
        _ => return Err(HOST_ERROR.into()),
    };
    client
        .build()
        .map_err(|_| "Could not initialize the image request".into())
}

fn sniff_image(bytes: &[u8]) -> Result<&'static str, String> {
    match bytes {
        [137, b'P', b'N', b'G', 13, 10, 26, 10, ..] => Ok("image/png"),
        [255, 216, 255, ..] => Ok("image/jpeg"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Ok("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Ok("image/webp"),
        _ => Err("Unsupported remote image format".into()),
    }
}

enum ImageResponse {
    Body(Vec<u8>),
    Redirect(Url),
}

async fn request_image(url: &Url) -> Result<ImageResponse, String> {
    let mut response = image_client(url)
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
        let next = url.join(location).map_err(|_| "Invalid image redirect")?;
        validate_image_url(&next)?;
        return Ok(ImageResponse::Redirect(next));
    }
    if !response.status().is_success() {
        return Err(format!(
            "Image host returned HTTP {}",
            response.status().as_u16()
        ));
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
    Ok(ImageResponse::Body(bytes))
}

#[tauri::command]
pub async fn load_agent_image(
    app: AppHandle,
    approvals: tauri::State<'_, ImageApprovals>,
    token: String,
) -> Result<tauri::ipc::Response, String> {
    let token = uuid::Uuid::parse_str(&token).map_err(|_| "Image approval expired")?;
    let (mut url, _) = approvals
        .tokens
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&token)
        .filter(|(_, expires)| *expires > Instant::now())
        .ok_or("Image approval expired")?;
    for attempt in 0..=MAX_REDIRECTS {
        let result = tokio::time::timeout(TIMEOUT, request_image(&url))
            .await
            .map_err(|_| "Image request timed out")??;
        match result {
            ImageResponse::Body(bytes) => {
                let mime = sniff_image(&bytes)?;
                // IPC sends the sniffed MIME followed by a NUL byte and the image.
                let mut response = Vec::with_capacity(mime.len() + 1 + bytes.len());
                response.extend_from_slice(mime.as_bytes());
                response.push(0);
                response.extend_from_slice(&bytes);
                return Ok(tauri::ipc::Response::new(response));
            }
            ImageResponse::Redirect(next) if attempt < MAX_REDIRECTS => {
                if next.host() != url.host() {
                    let _prompt = approvals
                        .prompt
                        .try_lock()
                        .map_err(|_| "An image confirmation is already open")?;
                    confirm(&app, &next, "Allow image redirect").await?;
                }
                url = next;
            }
            ImageResponse::Redirect(_) => break,
        }
    }
    Err("Too many image redirects".into())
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

    #[test]
    fn image_type_comes_from_signature() {
        assert_eq!(sniff_image(b"\x89PNG\r\n\x1a\n").unwrap(), "image/png");
        assert_eq!(sniff_image(b"\xff\xd8\xff").unwrap(), "image/jpeg");
        assert_eq!(sniff_image(b"GIF89a").unwrap(), "image/gif");
        assert_eq!(
            sniff_image(b"RIFF\x00\x00\x00\x00WEBP").unwrap(),
            "image/webp"
        );
        assert!(sniff_image(b"<svg>").is_err());
    }

    #[tokio::test]
    async fn image_client_refuses_local_and_credentialed_urls() {
        for url in [
            "http://example.com/pic",
            "https://127.0.0.1/pic",
            "https://[::1]/pic",
            "https://localhost/pic",
            "https://user:password@example.com/pic",
            "https://example.com:8080/pic",
            "file:///image.png",
        ] {
            assert!(
                image_client(&Url::parse(url).unwrap()).await.is_err(),
                "{url}"
            );
        }
    }
}
