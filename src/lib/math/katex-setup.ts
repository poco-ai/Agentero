// Register mhchem once before any KaTeX consumer can render formulas. This
// covers notes, titles, and Streamdown/rehype-katex in Agent messages, including
// windows that render math before opening a note.
import "katex/contrib/mhchem";
