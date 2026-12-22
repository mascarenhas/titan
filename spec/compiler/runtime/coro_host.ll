; The C-capture and result homes live in the raw parent, never in the frame
; that calls setjmp. The adoption callback has no Titan closure or transfer row.
declare i32 @titan_adopt_invoke(ptr, ptr, i32, ptr, ptr)
declare i32 @adopt_action(ptr, ptr, ptr, ptr)
declare void @coro_middle(ptr)

%Environment = type {ptr, ptr, ptr}
define i32 @coro_raw(ptr %token, ptr %owner, i32 %reserve, ptr %context, ptr %observed, ptr %result) #0 {
  %capture = alloca i32
  %env = alloca %Environment
  %p1 = getelementptr %Environment, ptr %env, i32 0, i32 1
  %p2 = getelementptr %Environment, ptr %env, i32 0, i32 2
  store ptr %context, ptr %env
  store ptr %capture, ptr %p1
  store ptr %result, ptr %p2
  store i32 10, ptr %capture
  %status = notail call i32 @titan_adopt_invoke(ptr %token, ptr %owner, i32 %reserve, ptr @helper, ptr %env)
  %now = load i32, ptr %capture
  store i32 %now, ptr %observed
  ret i32 %status
}

define internal i32 @helper(ptr %cb, ptr %module, ptr %closure, ptr %env) #0 {
  %p1 = getelementptr %Environment, ptr %env, i32 0, i32 1
  %p2 = getelementptr %Environment, ptr %env, i32 0, i32 2
  %capture = load ptr, ptr %p1
  %result = load ptr, ptr %p2
  %old = load i32, ptr %capture
  %changed = add i32 %old, 1
  store i32 %changed, ptr %capture
  %status = notail call i32 @adopt_action(ptr %cb, ptr %module, ptr %closure, ptr %env)
  %returned = icmp eq i32 %status, 1
  br i1 %returned, label %publish, label %finish
publish:
  store i32 42, ptr %result
  br label %finish
finish:
  ret i32 %status
}

define i32 @exe_titanentry_lua(ptr %L) #0 !dbg !9 {
  notail call void @exe_bridge_titan(ptr %L, ptr null, ptr null), !dbg !10
  ret i32 0, !dbg !10
}

define internal void @exe_bridge_titan(ptr %L, ptr %module, ptr %closure) #0 !dbg !4 {
  notail call void @coro_middle(ptr %L), !dbg !5
  ret void, !dbg !6
}

attributes #0 = { noinline nomerge uwtable "disable-tail-calls"="true" }
!llvm.dbg.cu = !{!0}
!llvm.module.flags = !{!7, !8}
!0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, producer: "Titan", isOptimized: false, runtimeVersion: 0, emissionKind: FullDebug)
!1 = !DIFile(filename: "executable.titan", directory: ".")
!2 = !DISubroutineType(types: !3)
!3 = !{}
!4 = distinct !DISubprogram(name: "exe.bridge", linkageName: "exe_bridge_titan", scope: !1, file: !1, line: 20, type: !2, scopeLine: 20, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!5 = !DILocation(line: 21, column: 2, scope: !4)
!6 = !DILocation(line: 22, column: 2, scope: !4)
!7 = !{i32 2, !"Dwarf Version", i32 4}
!8 = !{i32 2, !"Debug Info Version", i32 3}
!9 = distinct !DISubprogram(name: "exe.bridge_titanentry_lua", linkageName: "exe_titanentry_lua", scope: !1, file: !1, line: 20, type: !2, scopeLine: 20, spFlags: DISPFlagDefinition, unit: !0)
!10 = !DILocation(line: 20, column: 1, scope: !9)
