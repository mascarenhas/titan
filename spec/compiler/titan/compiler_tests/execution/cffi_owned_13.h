#ifndef TITAN_SHARED_OWNER_HEADER
#define TITAN_SHARED_OWNER_HEADER
struct shared_payload { int number; };
typedef struct shared_payload *NativePointer;
typedef struct shared_payload NativeArray[];
#endif
