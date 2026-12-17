struct Item { int count; };
union Cell { int count; double number; };

static struct Item make_item(int value) {
    struct Item item = { value };
    return item;
}

static union Cell make_cell(int value) {
    union Cell cell = { .count = value };
    return cell;
}
