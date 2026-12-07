#[path = "../src/frontmatter.rs"]
#[allow(dead_code)]
mod frontmatter;

use frontmatter::{frontmatter_block, scalar_field};

#[test]
fn double_quoted_escapes_are_resolved() {
    let block = frontmatter_block("---\ndescription: \"Say \\\"hi\\\"\"\n---\n").unwrap();
    assert_eq!(
        scalar_field(block, "description").as_deref(),
        Some("Say \"hi\"")
    );
}

#[test]
fn single_quoted_apostrophes_are_resolved() {
    let block = frontmatter_block("---\nname: 'it''s'\n---\n").unwrap();
    assert_eq!(scalar_field(block, "name").as_deref(), Some("it's"));
}
