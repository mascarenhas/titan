; Each protected callback has the logical owner's DWARF name and a distinct
; verified linkageName. The ordinary activation and callback are both live.
declare i32 @titan_protect(ptr, ptr, ptr, i32)
declare void @trace_raise(ptr, i32)
declare void @trace_complete()

define void @"demo_\E2\84\B3_foo_titan"(ptr %L, i32 %mode) #0 !dbg !4 {
  %env = alloca i32
  store i32 %mode, ptr %env
  switch i32 %mode, label %protected [i32 -1, label %direct
                                      i32 3, label %outer]
protected:
  %status = notail call i32 @titan_protect(ptr %L, ptr @"demo_\E2\84\B3_foo_titan__protected_1", ptr %env, i32 1), !dbg !10
  br label %done, !dbg !10
direct:
  notail call void @trace_raise(ptr %L, i32 13), !dbg !11
  br label %done, !dbg !11
outer:
  notail call void @"demo_\E2\84\B3_foo_titan"(ptr %L, i32 0), !dbg !12
  br label %done, !dbg !12
done:
  notail call void @trace_complete(), !dbg !28
  ret void, !dbg !28
}

define internal void @"demo_\E2\84\B3_foo_titan__protected_1"(ptr %L, ptr %env) #0 !dbg !5 {
  %mode = load i32, ptr %env
  switch i32 %mode, label %simple [i32 1, label %nested
                                   i32 2, label %recursive
                                   i32 4, label %helper
                                   i32 5, label %recursive_protected
                                   i32 6, label %unregistered
                                   i32 7, label %bad_ordinal]
simple:
  notail call void @trace_raise(ptr %L, i32 44), !dbg !13
  br label %done, !dbg !13
nested:
  %status = notail call i32 @titan_protect(ptr %L, ptr @"demo_\E2\84\B3_foo_titan__protected_12", ptr %env, i32 1), !dbg !14
  br label %done, !dbg !14
recursive:
  notail call void @"demo_\E2\84\B3_foo_titan"(ptr %L, i32 -1), !dbg !15
  br label %done, !dbg !15
helper:
  notail call void @"demo_\E2\84\B3_helper_titan"(ptr %L), !dbg !16
  br label %done, !dbg !16
recursive_protected:
  notail call void @"demo_\E2\84\B3_foo_titan"(ptr %L, i32 0), !dbg !17
  br label %done, !dbg !17
unregistered:
  notail call void @raw_titan__protected_1(ptr %L), !dbg !18
  br label %done, !dbg !18
bad_ordinal:
  notail call void @"demo_\E2\84\B3_foo_titan__protected_0"(ptr %L), !dbg !19
  br label %done, !dbg !19
done:
  notail call void @trace_complete(), !dbg !29
  ret void, !dbg !29
}

define internal void @"demo_\E2\84\B3_foo_titan__protected_12"(ptr %L, ptr %env) #0 !dbg !6 {
  notail call void @trace_raise(ptr %L, i32 66), !dbg !20
  ret void, !dbg !20
}

define internal void @"demo_\E2\84\B3_helper_titan"(ptr %L) #0 !dbg !7 {
  notail call void @trace_raise(ptr %L, i32 88), !dbg !21
  ret void, !dbg !21
}

define internal void @raw_titan__protected_1(ptr %L) #0 !dbg !8 {
  notail call void @trace_raise(ptr %L, i32 99), !dbg !22
  ret void, !dbg !22
}

define internal void @"demo_\E2\84\B3_foo_titan__protected_0"(ptr %L) #0 !dbg !9 {
  notail call void @trace_raise(ptr %L, i32 101), !dbg !23
  ret void, !dbg !23
}

; A different owner cannot consume a pending protected-frame match.
define void @"demo_\E2\84\B3_bar_titan"(ptr %L, i32 %mode) #0 !dbg !24 {
  %env = alloca i32
  store i32 %mode, ptr %env
  %status = notail call i32 @titan_protect(ptr %L, ptr @"demo_\E2\84\B3_foo_titan__protected_1", ptr %env, i32 1), !dbg !25
  notail call void @trace_complete(), !dbg !30
  ret void, !dbg !30
}

attributes #0 = { noinline nomerge uwtable "disable-tail-calls"="true" }
!llvm.dbg.cu = !{!0}
!llvm.module.flags = !{!26, !27}
!0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, producer: "Titan", isOptimized: false, runtimeVersion: 0, emissionKind: FullDebug)
!1 = !DIFile(filename: "outline.titan", directory: ".")
!2 = !DISubroutineType(types: !3)
!3 = !{}
!4 = distinct !DISubprogram(name: "demo.foo", linkageName: "demo_\E2\84\B3_foo_titan", scope: !1, file: !1, line: 10, type: !2, scopeLine: 10, spFlags: DISPFlagDefinition, unit: !0)
!5 = distinct !DISubprogram(name: "demo.foo", linkageName: "demo_\E2\84\B3_foo_titan__protected_1", scope: !1, file: !1, line: 40, type: !2, scopeLine: 40, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!6 = distinct !DISubprogram(name: "demo.foo", linkageName: "demo_\E2\84\B3_foo_titan__protected_12", scope: !1, file: !1, line: 60, type: !2, scopeLine: 60, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!7 = distinct !DISubprogram(name: "demo.helper", linkageName: "demo_\E2\84\B3_helper_titan", scope: !1, file: !1, line: 80, type: !2, scopeLine: 80, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!8 = distinct !DISubprogram(name: "raw_titan__protected_1", linkageName: "raw_titan__protected_1", scope: !1, file: !1, line: 90, type: !2, scopeLine: 90, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!9 = distinct !DISubprogram(name: "demo.bad", linkageName: "demo_\E2\84\B3_foo_titan__protected_0", scope: !1, file: !1, line: 100, type: !2, scopeLine: 100, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!10 = !DILocation(line: 10, column: 2, scope: !4)
!11 = !DILocation(line: 13, column: 2, scope: !4)
!12 = !DILocation(line: 15, column: 2, scope: !4)
!13 = !DILocation(line: 44, column: 2, scope: !5)
!14 = !DILocation(line: 45, column: 2, scope: !5)
!15 = !DILocation(line: 47, column: 2, scope: !5)
!16 = !DILocation(line: 49, column: 2, scope: !5)
!17 = !DILocation(line: 51, column: 2, scope: !5)
!18 = !DILocation(line: 53, column: 2, scope: !5)
!19 = !DILocation(line: 55, column: 2, scope: !5)
!20 = !DILocation(line: 66, column: 2, scope: !6)
!21 = !DILocation(line: 88, column: 2, scope: !7)
!22 = !DILocation(line: 99, column: 2, scope: !8)
!23 = !DILocation(line: 101, column: 2, scope: !9)
!24 = distinct !DISubprogram(name: "demo.bar", linkageName: "demo_\E2\84\B3_bar_titan", scope: !1, file: !1, line: 110, type: !2, scopeLine: 110, spFlags: DISPFlagDefinition, unit: !0)
!25 = !DILocation(line: 111, column: 2, scope: !24)
!26 = !{i32 7, !"Dwarf Version", i32 4}
!27 = !{i32 2, !"Debug Info Version", i32 3}
!28 = !DILocation(line: 16, column: 2, scope: !4)
!29 = !DILocation(line: 56, column: 2, scope: !5)
!30 = !DILocation(line: 112, column: 2, scope: !24)
