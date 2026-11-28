"""Throwaway H0 benchmark fixture. Writes a synthetic paper to an empty scratch directory."""

import argparse
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("output", type=Path)
args = parser.parse_args()
root = args.output
if root.exists() and (not root.is_dir() or any(root.iterdir())):
    parser.error("output must be an empty directory or a new path")

(root / "sections").mkdir(parents=True)
parts = [r"""\documentclass{article}
\usepackage{amsmath,graphicx,booktabs,hyperref}
\title{A Synthetic Field Measurements Study}
\author{OrchestraTeX benchmark}
\begin{document}
\maketitle
\tableofcontents
\clearpage
"""]
paragraph = (
    "The instrument samples the reference field at regular intervals throughout "
    "each observation window. We compare adjacent records after removing the mean "
    "and report the resulting residual alongside the estimated background. "
    "The calibration record is retained so the measurement can be reproduced. "
    "A second pass compares each observation against the previous control window."
)
for section in range(1, 11):
    parts.append(rf"\input{{sections/study-{section}}}" + "\n" + r"\clearpage" + "\n")
    body = [rf"\section{{Measurement region {section}}}\label{{sec:{section}}}"]
    other = 1 if section != 1 else 10
    for page in range(1, 7):
        body += [
            rf"\subsection{{Observation window {page}}}",
            rf"See Section~\ref{{sec:{other}}} on page~\pageref{{sec:{other}}}, "
            rf"Figure~\ref{{fig:{section}-{page}}}, and the reference model~\cite{{calibration}}.",
            rf"\begin{{equation}} E_{{{section},{page}}} = \sum_{{i=1}}^n (x_i-\bar{{x}})^2 "
            rf"\label{{eq:{section}-{page}}}\end{{equation}}",
            r"\begin{figure}[tbp]\centering\fbox{\rule{0pt}{28mm}\rule{.62\linewidth}{0pt}}",
            rf"\caption{{Calibration box for window {section}.{page}}}\label{{fig:{section}-{page}}}\end{{figure}}",
            *([paragraph + "\n"] * 4),
        ]
        if page != 6:
            body.append(r"\clearpage")
    (root / f"sections/study-{section}.tex").write_text("\n\n".join(body) + "\n", encoding="utf-8")
parts.append(r"""\bibliographystyle{plain}
\bibliography{sources}
\end{document}
""")
(root / "paper.tex").write_text("".join(parts), encoding="utf-8")
(root / "sources.bib").write_text("""@book{calibration,
  author = {Ada Field},
  title = {Calibration Notes for an Imaginary Observatory},
  publisher = {Example Laboratory},
  year = {2025}
}
""", encoding="utf-8")
