#ifndef TITAN_TEST_SRC_VIS_FFI_H
#define TITAN_TEST_SRC_VIS_FFI_H

struct SrcVisOwned { int field; };

struct SrcVisFileMacro {
  char pad[sizeof(__FILE__)];
  int tail;
};
static struct SrcVisFileMacro src_vis_file_macro_object = {{0}, 1234};
static struct SrcVisFileMacro *src_vis_file_macro_make(void) {
  return &src_vis_file_macro_object;
}

typedef int src_vis_count;
static src_vis_count src_vis_count_value(void) { return 21; }

struct SrcVisLeft { int value; };
static struct SrcVisLeft src_vis_left_value = {7};
static struct SrcVisLeft *src_vis_left(void) { return &src_vis_left_value; }

struct SrcVisRight { int value; };

#endif
