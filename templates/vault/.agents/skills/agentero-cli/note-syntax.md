# Markdown in Vault notes

Use Markdown headings, paragraphs, lists, blockquotes, fenced code, links, images and GFM tables. Keep image destinations containing spaces inside angle brackets. Use `[[target|alias]]` for a note link, `![[target]]` for an embed and `> [!note]` for a callout.

Write inline KaTeX as `$…$`. Put the opening and closing `$$` on separate lines for a display equation, especially with `\tag` or an aligned environment. Existing `\(…\)` and `\[…\]` delimiters survive rich-text edits. Put TeX braces, comparison operators and alignment characters directly in formulas. Wrap literal examples in code.

For inline formatting use paired bare `u`, `mark`, `kbd`, `sub` and `sup` tags. The editor also reads `==highlight==` and saves it with `<mark>`. Use a complete `div`, `center`, `p align` or `iframe` block for existing layout HTML. Previews sanitize embedded HTML. Unknown tags and comments are kept as source. MDX expressions and JavaScript components are unsupported.

Rich-text saves use ATX headings, fenced code and asterisk thematic breaks. Use source mode for changes where the original Markdown spelling matters.
