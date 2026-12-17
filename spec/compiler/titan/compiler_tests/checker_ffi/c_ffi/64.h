typedef struct ffi_node ffi_node;
typedef ffi_node *ffi_node_ref;
struct ffi_node { int x; ffi_node *next; };
extern ffi_node *ffi_node_ptr;
