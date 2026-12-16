; The parent, not the setjmp frame or the skipped callback, owns the home.
%Env = type { i32 }

declare i32 @titan_protect(ptr, ptr, ptr, i32)
declare void @protected_action(ptr)

define internal void @body(ptr %L, ptr %env) noinline {
  %home = getelementptr %Env, ptr %env, i32 0, i32 0
  store i32 41, ptr %home
  notail call void @protected_action(ptr %L)
  store i32 42, ptr %home
  ret void
}

define i32 @protected_call(ptr %L, i32 %cleanup, ptr %observed) noinline {
  %env = alloca %Env
  %status = notail call i32 @titan_protect(ptr %L, ptr @body, ptr %env, i32 %cleanup)
  %home = getelementptr %Env, ptr %env, i32 0, i32 0
  %value = load i32, ptr %home
  store i32 %value, ptr %observed
  ret i32 %status
}

; One more live boundary per recursive entry. Only the C runtime owns SjLj.
declare i32 @observe_boundary(ptr, ptr)
declare void @abort() noreturn

define void @nested(ptr %L, ptr %depth) noinline {
  %more = call i32 @observe_boundary(ptr %L, ptr %depth)
  %done = icmp eq i32 %more, 0
  br i1 %done, label %exit, label %next

next:
  %status = notail call i32 @titan_protect(ptr %L, ptr @nested, ptr %depth, i32 1)
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %exit, label %failed

failed:
  call void @abort()
  unreachable

exit:
  ret void
}
