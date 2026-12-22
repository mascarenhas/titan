#pragma once
#include "cffi_macro_aggregates.h"
static inline agg_size agg_ref_plain(void) { return AGG_PLAIN; }
static inline agg_size agg_ref_designated(void) { return AGG_DESIGNATED; }
static inline agg_color agg_ref_red(void) { return AGG_RED; }
static inline agg_color agg_ref_cast(void) { return AGG_CAST; }
static inline agg_holder agg_ref_holder(void) { return AGG_HOLDER; }
static inline agg_number agg_ref_union(void) { return AGG_UNION; }
static inline agg_size agg_ref_operators(void) { return AGG_OPERATORS; }
static inline int agg_kind_of(const agg_size *s) { return s->kind; }
static inline int agg_sum(agg_color c) { return c.r + c.g + c.b + c.a; }
