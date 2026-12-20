#define DEFINE_TWIN struct Tag { long a; }; typedef struct { struct { int x; } first; struct { double y; } second; } Twin;
#define DEFINE_IMPLICIT typedef struct { struct { int x; } first; struct ImpTag *decl; struct { double y; } second; } ImplicitTwin;
DEFINE_TWIN
DEFINE_IMPLICIT
