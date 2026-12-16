; A separate DSO on Linux; a second statically linked module on wasm32.
; The callback into Lua suspends through the live native call. Its normal
; return raises at the following source line, never at the original yield.
declare void @coro_through(ptr)
declare void @coro_raise(ptr)

define i32 @provider_titanentry_lua(ptr %L) #0 !dbg !10 {
  notail call void @provider_explode_titan(ptr %L, ptr null, ptr null), !dbg !11
  ret i32 0, !dbg !11
}

define internal void @provider_explode_titan(ptr %L, ptr %module, ptr %closure) #0 !dbg !4 {
  notail call void @coro_through(ptr %L), !dbg !5
  notail call void @coro_raise(ptr %L), !dbg !6
  ret void, !dbg !7
}

attributes #0 = { noinline nomerge uwtable "disable-tail-calls"="true" }
!llvm.dbg.cu = !{!0}
!llvm.module.flags = !{!8, !9}
!0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, producer: "Titan", isOptimized: false, runtimeVersion: 0, emissionKind: FullDebug)
!1 = !DIFile(filename: "provider.titan", directory: ".")
!2 = !DISubroutineType(types: !3)
!3 = !{}
!4 = distinct !DISubprogram(name: "provider.explode", linkageName: "provider_explode_titan", scope: !1, file: !1, line: 40, type: !2, scopeLine: 40, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)
!5 = !DILocation(line: 41, column: 3, scope: !4)
!6 = !DILocation(line: 42, column: 3, scope: !4)
!7 = !DILocation(line: 43, column: 3, scope: !4)
!8 = !{i32 2, !"Dwarf Version", i32 4}
!9 = !{i32 2, !"Debug Info Version", i32 3}
!10 = distinct !DISubprogram(name: "provider.explode_titanentry_lua", linkageName: "provider_titanentry_lua", scope: !1, file: !1, line: 40, type: !2, scopeLine: 40, spFlags: DISPFlagDefinition, unit: !0)
!11 = !DILocation(line: 40, column: 1, scope: !10)
