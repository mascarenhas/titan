#ifndef TITAN_TEST_FOREIGN_FUNCS_FFI_H
#define TITAN_TEST_FOREIGN_FUNCS_FFI_H
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>

/* L85: fitting foreign literals in typed C contexts */
typedef struct ff_context { long long big; } ff_context;

/* L333: imported declarations shadowed by same-name function-like macros */
static int ff_declared_value = 41;
static int ff_shadow_value = 99;
static inline int *ff_declared_pointer(void) { return &ff_declared_value; }
static inline int ff_declared_add(int value) { return value + 2; }
#define ff_declared_pointer() ((const int *)&ff_shadow_value)
#define ff_declared_add(value) ((value) + 100)
#define ff_declared_alias ff_declared_add

/* L393: reserved module header + UCN entry family execution */
typedef int ff_int;
typedef int (*ff_callback)(int);
static inline int ff_apply(ff_callback callback, int value) { return callback(value); }

/* L479: raw C scalar conditions, pointer truth, sequencing, prepared targets */
static int ff_counter = 0;
static inline void ff_reset_counter(void) { ff_counter = 0; }
static inline int ff_next(void) { ff_counter += 1; return ff_counter; }
static inline int ff_counter_value(void) { return ff_counter; }
static int ff_trace = 0;
static int ff_slots[2] = { 0, 0 };
static inline void ff_reset_trace(void) {
  ff_trace = 0; ff_slots[0] = 0; ff_slots[1] = 0;
}
static inline int ff_value(int digit, int value) {
  ff_trace = ff_trace * 10 + digit; return value;
}
static inline int *ff_target(int digit, int index) {
  ff_trace = ff_trace * 10 + digit; return &ff_slots[index];
}
static inline int ff_trace_value(void) { return ff_trace; }
static inline int ff_slot(int index) { return ff_slots[index]; }

typedef struct ff_lvalue_holder {
  int *pointer;
  int index;
} ff_lvalue_holder;

static inline ff_lvalue_holder ff_first_slot(void) {
  ff_lvalue_holder holder;
  ff_slots[0] = 0; ff_slots[1] = 0;
  holder.pointer = &ff_slots[0]; holder.index = 0;
  return holder;
}
static inline int ff_retarget(ff_lvalue_holder *holder) {
  holder->pointer = &ff_slots[1]; return 9;
}
static inline int ff_reindex(ff_lvalue_holder *holder) {
  holder->index = 1; return 7;
}
typedef int (*ff_bin_callback)(int, int);
typedef int (*ff_unary_callback)(int);
typedef void *ff_void_pointer;
static inline int ff_old_callback(int value) { return 100 + value; }
static inline int ff_new_callback(int value) { return 200 + value; }
static inline ff_unary_callback ff_get_callback(void) { return ff_old_callback; }
typedef struct ff_callback_holder {
  ff_unary_callback callback;
} ff_callback_holder;
static inline ff_callback_holder ff_callback_holder_new(void) {
  ff_callback_holder holder;
  holder.callback = ff_old_callback;
  return holder;
}
static inline int ff_retarget_callback(ff_callback_holder *holder) {
  holder->callback = ff_new_callback;
  return 7;
}
static inline int ff_literals(_Bool flag, double number, const char *text) {
  return flag && number == 2.5 && text[0] == 'x';
}
static inline ff_lvalue_holder *ff_holder(void) {
  static ff_lvalue_holder holder;
  holder.pointer = ff_slots; holder.index = 1;
  return &holder;
}

/* L649: foreign floating numeric loops */
typedef double ff_double;

/* L676: local pointer outputs + native sizeof/alignof */
typedef struct ff_item { int value; } ff_item;
static inline int ff_outputs(ff_item **item, const char **text) {
  static ff_item object = { 7 };
  *item = &object;
  *text = "x";
  return 0;
}
static inline int ff_layout(size_t size, size_t alignment) {
  return size == sizeof(ff_item) && alignment == _Alignof(ff_item);
}

/* L1075: C99 operator results in foreign body */
static int ff_items[8];
static inline int *ff_at(int index) { return &ff_items[index]; }
static inline long ff_first_difference(int count, ...) {
  va_list arguments;
  va_start(arguments, count);
  ptrdiff_t value = va_arg(arguments, ptrdiff_t);
  va_end(arguments);
  return (long)value;
}
static inline int ff_first_int(int count, ...) {
  va_list arguments;
  va_start(arguments, count);
  int value = va_arg(arguments, int);
  va_end(arguments);
  return value;
}

/* L1139: lazy foreign elseif conditions */
static int ff_cond_trace = 0;
static inline int ff_condition(int digit, int selected) {
  ff_cond_trace = ff_cond_trace * 10 + digit;
  return digit == selected;
}
static inline void ff_clear_cond(void) { ff_cond_trace = 0; }
static inline int ff_observed_cond(void) { return ff_cond_trace; }

/* L1179: C ABI for source foreign call statements and deferred calls */
static int ff_acc = 0;
static inline void ff_reset_acc(void) { ff_acc = 0; }
static inline int ff_add_acc(int value) { ff_acc += value; return ff_acc; }
static inline int ff_current_acc(void) { return ff_acc; }

/* L1216: raw pointer carriers in written pointer casts */
static void *ff_slot_ptr = 0;
static inline void *ff_pointer_source(void) { return &ff_slot_ptr; }
static inline void ff_pointer_sink(void **pointer) { *pointer = (void *)"written"; }
static inline int ff_written(void) {
  return ff_slot_ptr != 0 && ((const char *)ff_slot_ptr)[0] == 'w';
}

/* L722: zeroes automatic foreign locals (struct, arrays, FAM, union) at declaration */
typedef struct ff_result {
  const unsigned char *message;
  unsigned long length;
  int status;
} ff_result;
typedef struct ff_tail { int count; int items[]; } ff_tail;
typedef union ff_wide { char tag; long long big; } ff_wide;
#define FF_COUNT 4
static inline int ff_fill(ff_result *out) {
  if (out->message != 0 || out->length != 0 || out->status != 0) return -1;
  out->message = (const unsigned char *)"abc";
  out->length = 3;
  out->status = 7;
  return 0;
}
static inline int ff_sum(const int *items, int count) {
  int total = 0;
  for (int index = 0; index < count; index++) total += items[index];
  return total;
}
static inline int ff_tail_sum(const ff_tail *tail) {
  return ff_sum(tail->items, tail->count);
}

/* L826: foreign body lowering shapes (struct + FAM + full shape suite) */
typedef struct ff_pair { int left; int right; } ff_pair;
#endif
