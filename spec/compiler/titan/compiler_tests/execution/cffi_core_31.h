typedef struct ffi_node ffi_node;
typedef ffi_node *ffi_node_ref;
struct ffi_node { int x; ffi_node *next; };
static ffi_node ffi_tail = { 5, 0 };
static ffi_node ffi_head = { 7, &ffi_tail };
static ffi_node *ffi_head_ptr = &ffi_head;
