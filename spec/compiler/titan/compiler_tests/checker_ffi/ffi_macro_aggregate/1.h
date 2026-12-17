/* Object-like macros whose replacement is a C compound literal. Titan
 * imports the pointer-free, complete ones whose initializers are constant;
 * every other one has one recorded reason. */
#ifndef TITAN_SPEC_FFI_065_MACRO_AGGREGATES_H
#define TITAN_SPEC_FFI_065_MACRO_AGGREGATES_H

typedef unsigned char agg_u8;
typedef int agg_vec3[3];
typedef int *agg_int_pointer;

typedef struct agg_color { agg_u8 r, g, b, a; } agg_color;
typedef struct { int kind; float value; } agg_size;
typedef union { int whole; float fraction; } agg_number;
typedef struct { int values[3]; agg_size inner; } agg_holder;
typedef struct { int *items; } agg_list;
typedef struct { int count; int data[]; } agg_flexible;
typedef struct { agg_list list; } agg_nested_list;
typedef struct { void (*callback)(void); } agg_callback;
struct agg_incomplete;

enum agg_kind { AGG_FIXED, AGG_GROW = 4, value = 7 };

int agg_helper(int);
extern int agg_global;

#define AGG_LITERAL(type) (type)

/* Published. */
#define AGG_PLAIN (agg_size){ AGG_GROW, 1 }
#define AGG_PARENTHESIZED ((agg_size){ AGG_FIXED, 2.5f })
#define AGG_DESIGNATED ((agg_size){ .value = 0.5, .kind = AGG_GROW })
#define AGG_ENUMERATOR_DESIGNATOR ((agg_size){ .value = value })
#define AGG_RED AGG_LITERAL(agg_color){ 230, 41, 55, 255 }
#define AGG_UNION ((agg_number){ .fraction = 1.5f })
#define AGG_HOLDER ((agg_holder){ { 1, 2, [2] = 3 }, (agg_size){ sizeof(int[4]), -1 } })
#define AGG_OPERATORS ((agg_size){ (1 << 3) | ~0 & 0x7f, AGG_GROW > 1 ? (float)2 : 'x' })
#define AGG_SIZES ((agg_size){ sizeof(agg_color), sizeof(agg_vec3) })
#define AGG_CAST ((agg_color){ (agg_u8)300, (unsigned char)1, (enum agg_kind)2 })
#define AGG_TAG ((struct agg_color){ 1, 2, 3, 4 })

#if 0
#define AGG_REDEFINED ((agg_size){ agg_helper(1), 0 })
#else
#define AGG_REDEFINED ((agg_size){ 1, 0 })
#endif

/* Not compound literals in the imported sense: a member of a temporary. */
#define AGG_MEMBER ((agg_size){ 1, 2 }).kind
#define AGG_MEMBER_UNPARENTHESIZED (agg_size){ 1, 2 }.kind

/* Rejected by the initializer. */
#define AGG_CALL ((agg_size){ agg_helper(1), 0 })
#define AGG_ADDRESS ((agg_size){ (int)(long)&agg_global, 0 })
#define AGG_STRING ((agg_holder){ { 1, "abc"[1] } })
#define AGG_STRING_VALUE ((agg_size){ "abc"[0] })
#define AGG_OBJECT ((agg_size){ agg_global, 0 })
#define AGG_INCREMENT ((agg_size){ agg_global++, 0 })
#define AGG_ASSIGNMENT ((agg_size){ agg_global = 1, 0 })
#define AGG_COMMA ((agg_size){ (1, 2), 0 })
#define AGG_SIZEOF_EXPRESSION ((agg_size){ sizeof agg_global, 0 })
#define AGG_SIZEOF_VARIABLE ((agg_size){ sizeof(int[agg_global]), 0 })
#define AGG_POINTER_CAST ((agg_size){ (int)(agg_int_pointer)0, 0 })
#define AGG_NESTED_CALL ((agg_holder){ .inner = (agg_size){ agg_helper(2) } })

/* Rejected by the type. */
#define AGG_SCALAR (int){ 3 }
#define AGG_ARRAY (int[]){ 1, 2 }
#define AGG_ARRAY_TYPEDEF ((agg_vec3){ 1, 2, 3 })
#define AGG_INCOMPLETE ((struct agg_incomplete){ 0 })
#define AGG_FLEXIBLE ((agg_flexible){ 0 })
#define AGG_POINTER ((agg_list){ 0 })
#define AGG_NESTED_POINTER ((agg_nested_list){ { 0 } })
#define AGG_FUNCTION_POINTER ((agg_callback){ 0 })

#endif
