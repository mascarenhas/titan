#ifndef TITAN_TEST_SRC_VIS_RETAINED_ALIAS_H
#define TITAN_TEST_SRC_VIS_RETAINED_ALIAS_H

#include "src_vis_retained_base.h"

typedef struct SrcVisRetained SrcVisRetainedAlias;
static SrcVisRetainedAlias src_vis_retained_obj = {33};
static SrcVisRetainedAlias *src_vis_retained_get(void) {
  return &src_vis_retained_obj;
}

#endif
