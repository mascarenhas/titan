#ifndef CHECKER_QUALIFIED_VALUES_H
#define CHECKER_QUALIFIED_VALUES_H

typedef int qv_a;
typedef int qv_b;
typedef const int qv_const_int;
typedef const double qv_const_double;
typedef struct qv_point { int x; int y; } qv_point;
typedef qv_point qv_alias;
typedef const qv_point qv_view;
typedef struct qv_other { int x; int y; } qv_other;

static qv_a qv_a_value = 1;
static qv_const_int qv_const_value = 7;
static qv_const_double qv_double_value = 2.5;
static qv_point qv_point_value = {4, 5};
static qv_view qv_view_value = {11, 13};

#endif
