// Curated independently. The leading structural/common commands follow the usage
// observations in https://www.overleaf.com/blog/523-a-data-driven-approach-to-latex-autocomplete
// The remainder is a broad, approximate ordering, not a published frequency table.
const names =
  `begin end item section subsection textbf label ref cite caption centering chapter usepackage documentclass includegraphics textit emph frac alpha beta gamma delta title author date maketitle input include footnote url href subsubsection paragraph tableofcontents texttt underline newcommand renewcommand sqrt sum int left right cdot times leq geq infty mathbb mathcal mathbf mathrm mathit operatorname eqref pageref autoref citep citet bibliography bibliographystyle itemize newline newpage columnbreak clearpage hspace vspace par noindent linewidth textwidth columnwidth includeonly graphicspath setlength addtolength rule raisebox makebox framebox parbox multicolumn multirow hline cline toprule midrule bottomrule cmidrule textwidth linewidth columnwidth baselineskip textheight paperwidth paperheight pagestyle thispagestyle pagenumbering appendix abstract thanks today protect phantom vphantom hphantom mbox fbox ensuremath text normalfont textrm textsf textsc textsl textup textnormal uppercase lowercase MakeUppercase MakeLowercase tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge bfseries mdseries itshape slshape scshape upshape rmfamily sffamily ttfamily selectfont verb verbatiminput lstinputlisting urlstyle hypersetup index glossary gls acronym printindex printglossary addcontentsline addtocontents contentsline listoffigures listoftables listofalgorithms addbibresource printbibliography nocite footnotemark footnotetext marginpar todonotes todo color textcolor colorbox fcolorbox definecolor pagecolor normalcolor emph textsuperscript textsubscript superscript subscript foreignlanguage selectlanguage hyphenation linebreak nolinebreak pagebreak nopagebreak samepage enquote quote blockquote verse dots ldots cdots vdots ddots dotsc dotsb dotsm dotsi dotso quad qquad thinspace negthinspace medspace thickspace hfill vfill hspace vspace smallskip medskip bigskip indent noindent null relax phantom smash llap rlap mathstrut strut boxed overline underline widehat widetilde hat tilde bar vec dot ddot acute grave breve check mathring overbrace underbrace overset underset stackrel substack binom dbinom tbinom dfrac tfrac cfrac genfrac nicefrac pmod bmod mod gcd lcm lim limsup liminf max min sup inf det dim ker hom arg deg exp log ln sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth Pr Re Im partial nabla ell hbar imath jmath aleph beth gimel daleth wp emptyset varnothing forall exists nexists neg land lor implies impliedby iff in notin ni subset supset subseteq supseteq subsetneq supsetneq cup cap setminus bigcup bigcap sqcup sqcap uplus bigoplus bigotimes bigodot oplus otimes odot ominus oslash circ bullet star ast dagger ddagger diamond triangle square angle measuredangle perp parallel mid nmid sim simeq approx cong equiv propto neq ne ll gg prec succ preceq succeq asymp doteq models vdash dashv bot top therefore because pm mp div backslash slash wr triangleleft triangleright bowtie join Relbar colon mapsto to gets rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow longrightarrow longleftarrow longleftrightarrow Longrightarrow Longleftarrow Longleftrightarrow hookrightarrow hookleftarrow up down uparrow downarrow updownarrow Uparrow Downarrow Updownarrow nearrow searrow swarrow nwarrow longmapsto iff epsilon varepsilon zeta eta theta vartheta iota kappa varkappa lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega sin cos tan sec csc cot arcsin arccos arctan sinh cosh tanh coth deg det dim exp gcd hom inf ker lg lim liminf limsup ln log max min Pr sup argmin argmax cases matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix array align aligned gather gathered split equation displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr left right middle over atop choose not tag notag nonumber intertext shortintertext numberwithin allowbreak hbox vbox mathchoice mathop mathrel mathbin mathord mathopen mathclose mathpunct mathinner boldsymbol bm pmb newtheorem theoremstyle qed qedhere proof`.split(
    /\s+/,
  );

const snippets: Record<string, string> = {
  begin: `begin{\${1:environment}}\n\t$0\n\\\\end{\${1:environment}}`,
  frac: `frac{\${1:numerator}}{\${2:denominator}}`,
  href: `href{\${1:url}}{\${2:text}}`,
  textcolor: `textcolor{\${1:color}}{\${2:text}}`,
  includegraphics: `includegraphics{\${1:file}}`,
  newcommand: `newcommand{\\\\\${1:name}}{\${2:definition}}`,
};
const argumentCommands = new Set(
  `documentclass usepackage section subsection subsubsection chapter paragraph title author date textbf textit texttt emph underline label ref eqref pageref autoref cite citep citet caption input include footnote url sqrt mathbb mathcal mathbf mathrm mathit operatorname text textcolor color bibliography bibliographystyle`.split(
    " ",
  ),
);

const nonCommands = new Set(
  "itemize equation align pmatrix bmatrix cases superscript subscript up down".split(" "),
);

export const latexCommands = [...new Set(names)]
  .filter((name) => !nonCommands.has(name))
  .map((label, rank) => ({
    label,
    rank,
    insertText: snippets[label] ?? (argumentCommands.has(label) ? `${label}{\${1:text}}` : label),
  }));

export const latexEnvironments =
  `document figure figure* table table* tabular equation equation* align align* gather gather* itemize enumerate abstract center frame theorem proof lemma definition quote minipage array matrix pmatrix bmatrix cases description verbatim`.split(
    " ",
  );
