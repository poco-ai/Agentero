use super::*;

#[test]
fn keeps_percent_in_field_values() {
    let entries = parse(
        "@misc{k,\n  url = {https://example.com/a%20b/c},\n  title = {50\\% of 100% runs}\n}",
    );
    assert_eq!(entries[0].fields["url"], "https://example.com/a%20b/c");
    assert_eq!(entries[0].fields["title"], "50% of 100% runs");
}
