#ifndef CHECKER_OWNED_COPIES_H
#define CHECKER_OWNED_COPIES_H

typedef struct oc_pair { int left; int right; } oc_pair;
typedef union oc_cell { int number; double real; } oc_cell;
typedef struct oc_packet { int tag; int items[]; } oc_packet;
typedef enum oc_flag { OC_LOW, OC_HIGH } oc_flag;

oc_pair oc_make(void);

#endif
