#ifndef CHECKER_STORAGE_GRAPHS_H
#define CHECKER_STORAGE_GRAPHS_H

extern const int graph_matrix[2][3];
extern void graph_take(void *pointer);
extern void graph_observe(const void *pointer);

typedef int (*graph_callback)(int);

struct graph_flexible { int count; int data[]; };
struct graph_holder { struct graph_flexible *flexible; };
struct graph_node { int value; struct graph_node *next; };
typedef struct graph_holder graph_holder;
typedef struct graph_node graph_node;

#endif
