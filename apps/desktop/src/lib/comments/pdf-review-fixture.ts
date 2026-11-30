/** Small generated PDF with predictable text and review coordinates. */
export function syntheticReviewPdf({
  annotated = false,
  text = "Canopy air temperature",
  pages = 1,
}: {
  annotated?: boolean;
  text?: string;
  pages?: number;
} = {}) {
  const stream = `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, () => "3 0 R").join(" ")}] /Count ${pages} >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R ${annotated ? "/Annots [6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R]" : ""} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  if (annotated) {
    objects.push(
      "<< /Type /Annot /Subtype /Highlight /Rect [72 699 198 713] /QuadPoints [72 713 198 713 72 699 198 699] /T (Avery) /Contents (Clarify the measurement method.) >>",
      "<< /Type /Annot /Subtype /Text /Rect [300 690 314 709] /T (Robin) /Contents (Add the sampling dates.) /Popup 11 0 R >>",
      "<< /Type /Annot /Subtype /Text /Rect [300 690 314 709] /T (Morgan) /Contents (I will check the field log.) /IRT 7 0 R /RT /R >>",
      "<< /Type /Annot /Subtype /Underline /Rect [72 699 198 713] /QuadPoints [72 713 198 713 72 699 198 699] /T (Avery) /Contents (Add units.) >>",
      "<< /Type /Annot /Subtype /StrikeOut /Rect [72 699 198 713] /QuadPoints [72 713 198 713 72 699 198 699] /T (Avery) /Contents (Consider removing this.) >>",
      "<< /Type /Annot /Subtype /Popup /Rect [320 690 510 780] /Parent 7 0 R >>",
      "<< /Type /Annot /Subtype /FreeText /Rect [310 615 440 646] /DA (/Helv 12 Tf 0 g) /T (Robin) /Contents (Compare the two sites.) >>",
    );
  }
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
