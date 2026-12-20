#define ANON_CELL ((struct { int value; }){ 9 })
#define ANON_ROW ((struct { struct { int id; } inner; }){{ 10 }})
