#include "titan/ffi.h"
typedef struct ns_point { int x; int y; } ns_point;
typedef const ns_point ns_const_point;
typedef union ns_cell { int count; double number; } ns_cell;
typedef int ns_row[3];
typedef int ns_short_row[2];
typedef int ns_symbolic_row[(1 + 2)];
typedef const int ns_const_row[3];
typedef int ns_incomplete_row[];
typedef struct ns_incomplete ns_incomplete;
typedef struct ns_packet { int count; char data[]; } ns_packet;
typedef union ns_packet_union { ns_packet packet; int tag; } ns_packet_union;
typedef struct ns_packet_outer { ns_packet_union storage; } ns_packet_outer;
typedef struct ns_gc_value { TValue value; } ns_gc_value;
typedef union ns_gc_union { Udata *object; int count; } ns_gc_union;
typedef struct ns_gc_outer { ns_gc_union cells[2]; } ns_gc_outer;
static ns_row ns_source_row;
static ns_short_row ns_source_short_row;
