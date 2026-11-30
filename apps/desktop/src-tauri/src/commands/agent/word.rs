use super::{binary, MAX_ATTACHMENT_SIZE};
use roxmltree::{Document, Node, ParsingOptions};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{Cursor, Read},
    path::Path,
    sync::Mutex,
};
use tauri::State;
use zip::ZipArchive;

const WORD: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MATH: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAX_ENTRIES: usize = 512;
const MAX_EXPANDED: u64 = 64 * 1024 * 1024;
const MAX_XML: u64 = 8 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WordImport {
    markdown_path: String,
    absolute_markdown_path: String,
    words: usize,
    pages: Option<u32>,
    preview: String,
}

#[tauri::command]
pub async fn agent_import_word(
    state: State<'_, Mutex<crate::commands::fs::ProjectState>>,
    project_path: String,
    data_url: String,
) -> Result<WordImport, String> {
    let project = crate::commands::fs::require_open_project(&state, &project_path)?;
    if data_url.len() > MAX_ATTACHMENT_SIZE.div_ceil(3) * 4 + 128 {
        return Err("Word documents must be 20 MB or smaller.".into());
    }
    tokio::task::spawn_blocking(move || {
        let (mime, bytes) = binary::decode_data_url(&data_url)?;
        if mime != MIME || bytes.len() > MAX_ATTACHMENT_SIZE {
            return Err("Choose a Word document (.docx) of 20 MB or less.".into());
        }
        import(Path::new(&project), bytes)
    })
    .await
    .map_err(|error| error.to_string())?
}

type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;

fn open_archive(bytes: &[u8]) -> Result<Archive<'_>, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "This file is not a readable Word document.")?;
    check_entry_count(bytes, &archive)?;
    let mut expanded = 0u64;
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index).map_err(|e| e.to_string())?;
        expanded = expanded.saturating_add(entry.size());
        if expanded > MAX_EXPANDED {
            return Err("This Word document exceeds the 64 MB expanded size limit.".into());
        }
    }
    Ok(archive)
}

fn check_entry_count(bytes: &[u8], archive: &Archive<'_>) -> Result<(), String> {
    // zip indexes entries by name. Count the physical records before trusting that index.
    let mut directory = bytes
        .get(archive.central_directory_start() as usize..)
        .ok_or("This Word document has an invalid file directory.")?;
    let mut count = 0;
    while directory.starts_with(b"PK\x01\x02") {
        count += 1;
        if count > MAX_ENTRIES {
            return Err("This Word document contains too many files.".into());
        }
        let header = directory
            .get(..46)
            .ok_or("Incomplete Word file directory.")?;
        let extra_bytes: usize = header[28..34]
            .chunks_exact(2)
            .map(|length| usize::from(u16::from_le_bytes([length[0], length[1]])))
            .sum();
        directory = directory
            .get(46 + extra_bytes..)
            .ok_or("Incomplete Word file directory.")?;
    }
    if count != archive.len() {
        return Err("This Word document has an invalid or duplicate file entry.".into());
    }
    Ok(())
}

fn read_part(archive: &mut Archive<'_>, name: &str, limit: u64) -> Result<Option<Vec<u8>>, String> {
    let file = match archive.by_name(name) {
        Ok(file) => file,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let declared_size = file.size();
    if declared_size > limit {
        return Err(format!("{name} exceeds the Word document size limit."));
    }
    let mut bytes = Vec::new();
    file.take(declared_size + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 != declared_size {
        return Err(format!("{name} has an invalid expanded size."));
    }
    Ok(Some(bytes))
}

fn xml(archive: &mut Archive<'_>, name: &str) -> Result<Option<String>, String> {
    read_part(archive, name, MAX_XML)?
        .map(|bytes| {
            let (text, _, malformed) = encoding_rs::UTF_8.decode(&bytes);
            // Word normally emits UTF-8. Accept UTF-16 with its byte order mark as well.
            if malformed {
                if let Some((encoding, bom)) = encoding_rs::Encoding::for_bom(&bytes) {
                    let (text, malformed) = encoding.decode_without_bom_handling(&bytes[bom..]);
                    if !malformed {
                        return Ok(text.into_owned());
                    }
                }
                return Err(format!("{name} contains invalid XML text."));
            }
            Ok(text.into_owned())
        })
        .transpose()
}

fn parse(text: &str) -> Result<Document<'_>, String> {
    let document = Document::parse_with_options(
        text,
        ParsingOptions {
            nodes_limit: 200_000,
            ..ParsingOptions::default()
        },
    )
    .map_err(|error| format!("Could not read Word document XML: {error}"))?;
    for node in document.descendants() {
        if node.ancestors().take(65).count() == 65 {
            return Err("This Word document has too many nested elements.".into());
        }
    }
    Ok(document)
}

fn child<'a, 'i>(node: Node<'a, 'i>, name: &str) -> Option<Node<'a, 'i>> {
    node.children().find(|node| node.has_tag_name((WORD, name)))
}

fn value<'a>(node: Node<'a, '_>) -> Option<&'a str> {
    node.attribute((WORD, "val"))
}

fn property<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    value(child(node, name)?)
}

fn media_part(target: &str) -> Option<(&str, &str)> {
    let name = target
        .strip_prefix("media/")
        .or_else(|| target.strip_prefix("/word/media/"))?;
    if !name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return None;
    }
    let extension = match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "png" => "png",
        "jpg" | "jpeg" => "jpg",
        "gif" => "gif",
        "webp" => "webp",
        "tiff" | "tif" => "tiff",
        "bmp" => "bmp",
        _ => return None,
    };
    Some((name, extension))
}

fn image_matches(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" => bytes.starts_with(b"\xff\xd8\xff"),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "tiff" => bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*"),
        "bmp" => bytes.starts_with(b"BM"),
        _ => false,
    }
}

type Images = HashMap<String, String>;
type Files = Vec<(String, Vec<u8>)>;

fn images(archive: &mut Archive<'_>) -> Result<(Images, Files), String> {
    let mut references = HashMap::new();
    let mut files = Vec::new();
    let mut extracted = HashMap::<&str, String>::new();
    let Some(relationships) = xml(archive, "word/_rels/document.xml.rels")? else {
        return Ok((references, files));
    };
    let document = parse(&relationships)?;
    for rel in document
        .root_element()
        .children()
        .filter(|node| node.is_element())
    {
        if rel.attribute("Type")
            != Some(concat!(
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
                "/image"
            ))
            || rel.attribute("TargetMode") == Some("External")
        {
            continue;
        }
        let Some((id, (name, ext))) = rel
            .attribute("Id")
            .zip(rel.attribute("Target").and_then(media_part))
        else {
            continue;
        };
        if let Some(filename) = extracted.get(name) {
            references.insert(id.to_owned(), filename.clone());
            continue;
        }
        let Some(bytes) = read_part(archive, &format!("word/media/{name}"), MAX_EXPANDED)? else {
            continue;
        };
        if image_matches(ext, &bytes) {
            let filename = format!("figure-{:03}.{ext}", files.len() + 1);
            references.insert(id.to_owned(), filename.clone());
            extracted.insert(name, filename.clone());
            files.push((filename, bytes));
        }
    }
    Ok((references, files))
}

struct Renderer<'a, 'i> {
    styles: HashMap<&'a str, Node<'a, 'i>>,
    levels: HashMap<(&'a str, u8), &'a str>,
    numbers: HashMap<&'a str, &'a str>,
    images: &'a Images,
}

impl<'a, 'i> Renderer<'a, 'i> {
    fn new(styles: &'a Document<'i>, numbering: &'a Document<'i>, images: &'a Images) -> Self {
        let styles = styles
            .root_element()
            .children()
            .filter_map(|node| Some((node.attribute((WORD, "styleId"))?, node)))
            .collect();
        let mut levels = HashMap::new();
        let mut numbers = HashMap::new();
        for node in numbering
            .root_element()
            .children()
            .filter(|node| node.is_element())
        {
            if let Some(id) = node.attribute((WORD, "abstractNumId")) {
                for level in node
                    .children()
                    .filter(|node| node.has_tag_name((WORD, "lvl")))
                {
                    if let Some((depth, format)) = level
                        .attribute((WORD, "ilvl"))
                        .and_then(|depth| depth.parse().ok())
                        .zip(property(level, "numFmt"))
                    {
                        levels.insert((id, depth), format);
                    }
                }
            }
            if let Some((id, base)) = node
                .attribute((WORD, "numId"))
                .zip(property(node, "abstractNumId"))
            {
                numbers.insert(id, base);
            }
        }
        Self {
            styles,
            levels,
            numbers,
            images,
        }
    }

    fn style_chain(&self, id: Option<&str>) -> impl Iterator<Item = Node<'a, 'i>> + '_ {
        let first = id.and_then(|id| self.styles.get(id)).copied();
        std::iter::successors(first, |node| {
            self.styles.get(property(*node, "basedOn")?).copied()
        })
        .take(32)
    }

    fn paragraph(&self, node: Node<'_, '_>) -> (String, bool) {
        let text = self.inlines(node);
        let text = text.trim();
        let Some(properties) = child(node, "pPr") else {
            return (text.to_owned(), false);
        };
        let style_id = property(properties, "pStyle");
        let names = style_id.into_iter().chain(
            self.style_chain(style_id)
                .filter_map(|style| property(style, "name")),
        );
        let mut caption = false;
        let mut heading = property(properties, "outlineLvl").and_then(heading_level);
        for name in names {
            let name = name.to_ascii_lowercase().replace(' ', "");
            caption |= name == "caption";
            heading = heading.or_else(|| {
                name.strip_prefix("heading")
                    .and_then(|level| level.parse::<usize>().ok())
                    .filter(|level| (1..=9).contains(level))
            });
        }
        let heading = heading.or_else(|| {
            self.style_chain(style_id)
                .filter_map(|style| child(style, "pPr"))
                .find_map(|props| property(props, "outlineLvl").and_then(heading_level))
        });
        if let Some(level) = heading {
            return (format!("{} {text}", "#".repeat(level.min(6))), false);
        }
        let number = child(properties, "numPr").or_else(|| {
            self.style_chain(style_id)
                .filter_map(|style| child(style, "pPr"))
                .find_map(|props| child(props, "numPr"))
        });
        if let Some(number) = number {
            let depth = property(number, "ilvl")
                .and_then(|level| level.parse::<u8>().ok())
                .unwrap_or(0)
                .min(8);
            if let Some(id) = property(number, "numId").filter(|id| *id != "0") {
                let format = self
                    .numbers
                    .get(id)
                    .and_then(|base| self.levels.get(&(*base, depth)));
                let mark = match format.copied() {
                    Some("none") => return (text.to_owned(), false),
                    None | Some("bullet") => "-",
                    Some(_) => "1.",
                };
                let indent = "    ".repeat(usize::from(depth));
                return (
                    format!(
                        "{indent}{mark} {}",
                        text.replace('\n', &format!("\n{indent}    "))
                    ),
                    true,
                );
            }
        }
        (
            if caption {
                format!("*{text}*")
            } else {
                text.to_owned()
            },
            false,
        )
    }

    fn inlines(&self, node: Node<'_, '_>) -> String {
        node.children()
            .filter(|node| node.is_element())
            .map(|node| {
                let tag = node.tag_name();
                match (tag.namespace(), tag.name()) {
                    (Some(WORD), "t") => escape_text(node.text().unwrap_or_default()),
                    (Some(WORD), "tab") => " ".into(),
                    (Some(WORD), "br" | "cr") => "  \n".into(),
                    (Some(WORD), "footnoteReference") => node
                        .attribute((WORD, "id"))
                        .and_then(|id| id.parse::<u32>().ok())
                        .map(|id| format!("[^{id}]"))
                        .unwrap_or_default(),
                    (Some(WORD), "pPr" | "rPr" | "del" | "moveFrom" | "instrText") => String::new(),
                    (Some(WORD), "drawing" | "pict") => {
                        let alt = node
                            .descendants()
                            .find_map(|node| node.attribute("descr"))
                            .map(escape_text)
                            .unwrap_or_else(|| "Image".into());
                        node.descendants()
                            .filter(|node| node.is_element())
                            .find_map(|node| {
                                node.attribute((REL, "embed"))
                                    .or_else(|| node.attribute((REL, "id")))
                                    .and_then(|id| self.images.get(id))
                            })
                            .map(|path| format!("![{alt}]({path})"))
                            .unwrap_or_else(|| format!("[Image unavailable: {alt}]"))
                    }
                    (Some(WORD), "r") => {
                        let text = self.inlines(node);
                        let props = child(node, "rPr");
                        let style = props.and_then(|props| property(props, "rStyle"));
                        let enabled = |name| {
                            props
                                .and_then(|props| child(props, name))
                                .or_else(|| {
                                    self.style_chain(style)
                                        .filter_map(|style| child(style, "rPr"))
                                        .find_map(|props| child(props, name))
                                })
                                .is_some_and(|node| {
                                    !matches!(value(node), Some("0" | "false" | "off"))
                                })
                        };
                        let mark = match (enabled("b"), enabled("i")) {
                            (true, true) => "***",
                            (true, false) => "**",
                            (false, true) => "*",
                            _ => "",
                        };
                        let trimmed = text.trim();
                        if trimmed.is_empty() || mark.is_empty() {
                            return text;
                        }
                        let start = text.len() - text.trim_start().len();
                        format!(
                            "{}{mark}{trimmed}{mark}{}",
                            &text[..start],
                            &text[start + trimmed.len()..]
                        )
                    }
                    (Some(MATH), "oMath") => format!("${}$", math(node)),
                    (Some(MATH), "oMathPara") => format!("$$\n{}\n$$", math(node)),
                    _ => self.inlines(node),
                }
            })
            .collect()
    }

    fn blocks(&self, node: Node<'_, '_>) -> String {
        let mut output = String::new();
        let mut previous_list = false;
        for node in node.children().filter(|node| node.is_element()) {
            let tag = node.tag_name();
            let (block, list) = match (tag.namespace(), tag.name()) {
                (Some(WORD), "p") => self.paragraph(node),
                (Some(WORD), "tbl") => (self.table(node), false),
                (Some(WORD), "sdt" | "sdtContent" | "customXml" | "ins") => {
                    (self.blocks(node), false)
                }
                (Some(MATH), "oMathPara") => (format!("$$\n{}\n$$", math(node)), false),
                _ => continue,
            };
            if block.trim().is_empty() {
                continue;
            }
            if !output.is_empty() {
                output.push_str(if previous_list && list { "\n" } else { "\n\n" });
            }
            output.push_str(&block);
            previous_list = list;
        }
        output
    }

    fn table(&self, node: Node<'_, '_>) -> String {
        let rows: Vec<Vec<String>> = node
            .children()
            .filter(|node| node.has_tag_name((WORD, "tr")))
            .map(|row| {
                row.children()
                    .filter(|node| node.has_tag_name((WORD, "tc")))
                    .map(|cell| {
                        self.blocks(cell)
                            .lines()
                            .filter(|line| !line.is_empty())
                            .collect::<Vec<_>>()
                            .join("<br>")
                    })
                    .collect()
            })
            .collect();
        let width = rows.iter().map(Vec::len).max().unwrap_or(0);
        if width == 0 {
            return String::new();
        }
        let rectangular = rows.len().saturating_mul(width) <= 200_000;
        let mut output = String::new();
        for (index, mut row) in rows.into_iter().enumerate() {
            if rectangular {
                row.resize(width, String::new());
            }
            if index > 0 {
                output.push('\n');
            }
            output.push_str(&format!("| {} |", row.join(" | ")));
            if index == 0 {
                output.push_str(&format!("\n|{}", " --- |".repeat(row.len())));
            }
        }
        output
    }
}

fn heading_level(value: &str) -> Option<usize> {
    value
        .parse::<usize>()
        .ok()
        .filter(|level| *level < 9)
        .map(|level| level + 1)
}

fn escape_text(text: &str) -> String {
    let mut clean = String::new();
    for ch in text.chars() {
        match ch {
            '&' => clean.push_str("&amp;"),
            '<' => clean.push_str("&lt;"),
            '>' => clean.push_str("&gt;"),
            '\\' | '*' | '_' | '[' | ']' | '|' | '`' | '$' => {
                clean.push('\\');
                clean.push(ch);
            }
            _ => clean.push(ch),
        }
    }
    clean
}

fn math(node: Node<'_, '_>) -> String {
    let arg = |name| {
        node.children()
            .find(|part| part.has_tag_name((MATH, name)))
            .map(math)
            .unwrap_or_default()
    };
    match node.tag_name().name() {
        "t" => node
            .text()
            .unwrap_or_default()
            .replace('\\', "\\backslash ")
            .replace('$', "\\$"),
        "f" => format!("\\frac{{{}}}{{{}}}", arg("num"), arg("den")),
        "sSup" => format!("{{{}}}^{{{}}}", arg("e"), arg("sup")),
        "sSub" => format!("{{{}}}_{{{}}}", arg("e"), arg("sub")),
        "sSubSup" => format!("{{{}}}_{{{}}}^{{{}}}", arg("e"), arg("sub"), arg("sup")),
        "rad" => {
            let degree = arg("deg");
            let degree = if degree.is_empty() {
                degree
            } else {
                format!("[{degree}]")
            };
            format!("\\sqrt{degree}{{{}}}", arg("e"))
        }
        _ => node
            .children()
            .filter(|node| node.is_element())
            .map(math)
            .collect(),
    }
}

fn import(project: &Path, bytes: Vec<u8>) -> Result<WordImport, String> {
    let mut archive = open_archive(&bytes)?;
    let main_xml =
        xml(&mut archive, "word/document.xml")?.ok_or("Word document content is missing.")?;
    let styles_xml = xml(&mut archive, "word/styles.xml")?;
    let numbering_xml = xml(&mut archive, "word/numbering.xml")?;
    let footnotes_xml = xml(&mut archive, "word/footnotes.xml")?;
    let properties_xml = xml(&mut archive, "docProps/app.xml")?;
    let (images, mut files) = images(&mut archive)?;

    let document = parse(&main_xml)?;
    let body = child(document.root_element(), "body").ok_or("Word document body is missing.")?;
    let styles = parse(styles_xml.as_deref().unwrap_or("<styles/>"))?;
    let numbering = parse(numbering_xml.as_deref().unwrap_or("<numbering/>"))?;
    let notes = parse(footnotes_xml.as_deref().unwrap_or("<footnotes/>"))?;
    let renderer = Renderer::new(&styles, &numbering, &images);
    let mut markdown = renderer.blocks(body);
    for note in notes
        .root_element()
        .children()
        .filter(|node| node.has_tag_name((WORD, "footnote")))
    {
        if let Some(id) = note
            .attribute((WORD, "id"))
            .and_then(|id| id.parse::<u32>().ok())
        {
            let text = renderer.blocks(note);
            if !text.is_empty() {
                markdown.push_str(&format!("\n\n[^{id}]: {}", text.replace('\n', "\n    ")));
            }
        }
    }
    if markdown.trim().is_empty() {
        return Err("This Word document has no readable content.".into());
    }
    markdown.push('\n');
    let visible_paragraphs = |root: Node<'_, '_>| {
        root.descendants()
            .filter(|node| node.has_tag_name((WORD, "p")))
            .map(|paragraph| {
                paragraph
                    .descendants()
                    .filter(|node| {
                        node.has_tag_name((WORD, "t"))
                            && !node
                                .ancestors()
                                .any(|parent| parent.has_tag_name((WORD, "del")))
                    })
                    .filter_map(|node| node.text())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
    };
    let words = visible_paragraphs(body)
        .iter()
        .chain(&visible_paragraphs(notes.root()))
        .map(|text| {
            text.split_whitespace()
                .filter(|word| word.chars().any(char::is_alphanumeric))
                .count()
        })
        .sum();
    let pages = properties_xml
        .as_deref()
        .map(parse)
        .transpose()?
        .and_then(|properties| {
            properties
                .root_element()
                .children()
                .find(|node| node.has_tag_name("Pages"))?
                .text()?
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|pages| *pages > 0)
        });
    let preview = markdown.chars().take(2200).collect();

    let id = uuid::Uuid::new_v4().to_string();
    let markdown_path = format!(".orchestratex/attachments/{id}/document.md");
    files.push(("document.md".to_owned(), markdown.into_bytes()));
    files.push(("original.docx".to_owned(), bytes));
    crate::commands::fs::write_attachment_bundle(project, &id, files)
        .map_err(|error| format!("Could not save the Word attachment: {error}"))?;
    Ok(WordImport {
        absolute_markdown_path: project.join(&markdown_path).to_string_lossy().into_owned(),
        markdown_path,
        words,
        pages,
        preview,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write};
    use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

    fn package(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in entries {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(content).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn converts_word_structure_and_saves_original_and_figures() {
        let main = format!(
            r#"<w:document xmlns:w="{WORD}" xmlns:m="{MATH}" xmlns:r="{REL}" xmlns:d="drawing"><w:body>
            <w:p><w:pPr><w:pStyle w:val="StudyTitle"/></w:pPr><w:r><w:t>Methods</w:t></w:r></w:p>
            <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Sample</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t> sites</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>Measure</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:numId w:val="5"/><w:ilvl w:val="1"/></w:numPr></w:pPr><w:r><w:t>Calibrate</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Site</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Reading</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>A | B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>21</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            <w:p><w:r><w:drawing><d:docPr descr="Canopy"/><d:blip r:embed="rPhoto"/></w:drawing></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t>Figure 1. Canopy.</w:t></w:r></w:p>
            <w:p><m:oMath><m:f><m:num><m:r><m:t>x</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></w:p>
            </w:body></w:document>"#
        );
        let styles = format!(
            r#"<w:styles xmlns:w="{WORD}"><w:style w:styleId="StudyTitle"><w:basedOn w:val="Heading2"/></w:style><w:style w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>"#
        );
        let numbering = format!(
            r#"<w:numbering xmlns:w="{WORD}"><w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="3"/></w:num></w:numbering>"#
        );
        let notes = format!(
            r#"<w:footnotes xmlns:w="{WORD}"><w:footnote w:id="1"><w:p><w:r><w:t>Calibration note.</w:t></w:r></w:p></w:footnote></w:footnotes>"#
        );
        let rels = format!(
            r#"<Relationships><Relationship Type="{REL}/image" Id="rPhoto" Target="media/canopy.PNG"/><Relationship Type="{REL}/image" Id="rOutside" Target="../elsewhere.png"/><Relationship Type="{REL}/image" Id="rExternal" Target="media/canopy.PNG" TargetMode="External"/></Relationships>"#
        );
        let png = b"\x89PNG\r\n\x1a\n";
        let original = package(&[
            ("word/document.xml", main.as_bytes()),
            ("word/styles.xml", styles.as_bytes()),
            ("word/numbering.xml", numbering.as_bytes()),
            ("word/footnotes.xml", notes.as_bytes()),
            ("word/_rels/document.xml.rels", rels.as_bytes()),
            (
                "docProps/app.xml",
                b"<Properties><Pages>2</Pages></Properties>",
            ),
            ("word/media/canopy.PNG", png),
            ("elsewhere.png", png),
        ]);
        let dir = tempfile::tempdir().unwrap();
        let project = dunce::canonicalize(dir.path()).unwrap();
        let result = import(&project, original.clone()).unwrap();
        assert_eq!(result.pages, Some(2));
        assert_eq!(result.words, 15);
        let path = project.join(result.markdown_path);
        let markdown = fs::read_to_string(&path).unwrap();
        for text in [
            "## Methods",
            "**Sample** *sites*[^1]",
            "1. Measure\n    - Calibrate",
            "| Site | Reading |\n| --- | --- |\n| A \\| B | 21 |",
            "![Canopy](figure-001.png)",
            "*Figure 1. Canopy.*",
            "$\\frac{x}{2}$",
            "[^1]: Calibration note.",
        ] {
            assert!(markdown.contains(text), "Missing {text:?} in {markdown}");
        }
        assert_eq!(result.preview, markdown);
        let bundle = path.parent().unwrap();
        assert_eq!(fs::read(bundle.join("original.docx")).unwrap(), original);
        assert_eq!(fs::read(bundle.join("figure-001.png")).unwrap(), png);
        assert_eq!(fs::read_dir(bundle).unwrap().count(), 3);
    }

    #[test]
    fn rejects_large_archives_and_unsafe_media_paths() {
        let names: Vec<_> = (0..=MAX_ENTRIES).map(|index| index.to_string()).collect();
        let entries: Vec<_> = names.iter().map(|name| (name.as_str(), &[][..])).collect();
        assert!(open_archive(&package(&entries))
            .unwrap_err()
            .contains("too many"));

        let mut duplicate = package(&[("one.xml", b"first"), ("two.xml", b"second")]);
        while let Some(offset) = duplicate.windows(7).position(|bytes| bytes == b"two.xml") {
            duplicate[offset..offset + 7].copy_from_slice(b"one.xml");
        }
        assert!(open_archive(&duplicate).unwrap_err().contains("duplicate"));

        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file(
            "huge",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        std::io::copy(&mut std::io::repeat(0).take(MAX_EXPANDED + 1), &mut zip).unwrap();
        let archive = zip.finish().unwrap().into_inner();
        assert!(open_archive(&archive)
            .unwrap_err()
            .contains("expanded size"));
        for path in [
            "../outside.png",
            "media/../outside.png",
            "media/%2e%2e.png",
            "media/a\\b.png",
            "/etc/file.png",
            "https://example.com/test.png",
            "media/shell.svg",
        ] {
            assert!(media_part(path).is_none(), "{path}");
        }
        assert!(parse(
            "<!DOCTYPE doc [<!ENTITY unsafe SYSTEM 'file:///etc/passwd'>]><doc>&unsafe;</doc>"
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlinked_attachment_directory() {
        let project_dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let project = dunce::canonicalize(project_dir.path()).unwrap();
        std::os::unix::fs::symlink(outside.path(), project.join(".orchestratex")).unwrap();
        let document = format!(
            r#"<w:document xmlns:w="{WORD}"><w:body><w:p><w:r><w:t>Text</w:t></w:r></w:p></w:body></w:document>"#
        );
        let original = package(&[("word/document.xml", document.as_bytes())]);
        assert!(import(&project, original)
            .unwrap_err()
            .contains("Could not save"));
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }
}
