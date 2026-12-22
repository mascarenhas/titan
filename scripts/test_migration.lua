-- 0.6.7 Busted discovery is a register of obligations, never execution evidence.
-- Run with the reference SDK's lua -E, from the repository root:
--   lua scripts/test_migration.lua --self-test
--   lua scripts/test_migration.lua --generate CLEAN_CHECKOUT LISTING NEW_DIRECTORY
--   lua scripts/test_migration.lua inventory.csv --ledger cases.jsonl
--   lua scripts/test_migration.lua --annotations cases.jsonl frontend-cases.jsonl
--   lua scripts/test_migration.lua inventory.csv linux.json windows.json ...
-- A lane has baseline, lane, host, target, profile, absolute root, cases (file,
-- line, title, optional fixture_key and outcome) and empty (file -> reason).
-- Exit 2 for unresolved fixture identities in a lane report, 1 for invalid input.
local script_dir = arg[0]:match("^(.*[/\\])") or ""
local json = dofile(script_dir .. "json_codec.lua")
local sha256 = { hex = assert(loadfile(script_dir .. "seed_manifest.lua"))("seed_manifest").sha256 }
local revision = "0164473319a3b121e920456d72608ac07e120f08"
local header = "file,registrations,locations,domain,primary_suite,stress,exclusive,c_helper,duplicate_excess"
local outcomes = { discovered = true, pending = true, unavailable = true,
    skipped = true, passed = true, failed = true }

local function read(path)
    local f <close> = assert(io.open(path, "rb"))
    return assert(f:read("a"))
end

local function text(s)
    return type(s) == "string" and s:find("%S")
end

local function size(t)
    local n = 0
    for _ in pairs(t) do n = n + 1 end
    return n
end

local function check_case(c)
    assert(math.type(c.line) == "integer" and c.line > 0 and type(c.title) == "string",
        "invalid registration in " .. c.file)
end

-- Sort by the actual tuple: neither a newline in a title nor the order of
-- discovery changes identity. Keep every occurrence, including identical rows.
local function order_cases(cases)
    table.sort(cases, function(a, b)
        if a.file ~= b.file then return a.file < b.file end
        if a.line ~= b.line then return a.line < b.line end
        return a.title < b.title
    end)
end

local function groups(cases)
    local i = 1
    return function()
        local first, c = i, cases[i]
        if not c then return end
        repeat
            i = i + 1
            local next_case = cases[i]
        until not next_case or next_case.file ~= c.file or next_case.line ~= c.line or next_case.title ~= c.title
        return c, first, i - 1
    end
end

local function summarize(cases)
    order_cases(cases)
    local files, locations, excess = {}, 0, 0
    for c, first, last in groups(cases) do
        local row = files[c.file]
        if not row then
            row = { registrations = 0, locations = 0, duplicate_excess = 0 }
            files[c.file] = row
        end
        if row.last_line ~= c.line then
            row.last_line = c.line
            row.locations = row.locations + 1
            locations = locations + 1
        end
        row.registrations = row.registrations + last - first + 1
        row.duplicate_excess = row.duplicate_excess + last - first
        excess = excess + last - first
    end
    return files, locations, excess
end

local function id_prefix(c)
    return ("%s@%d-%s-"):format(c.file, c.line, sha256.hex(c.title):sub(1, 16))
end

local function suites(tracked)
    local owners = {}
    local function assign(dir, suite, names)
        for name in names:gmatch("%S+") do
            local path = "spec/" .. dir .. name .. "_spec.lua"
            assert(tracked[path] and not owners[path], "invalid suite assignment: " .. path)
            owners[path] = suite
        end
    end
    assign("", "frontend", [[lexer parser location symtab typedecl types union_interface
        generic_validation maybe3 checker_recovery_index documentation linter dts_parser dts_bindgen]])
    assign("", "ffi", [[cdeclarator cdefines cdriver cpp cprobe cprobe_cache csemantics ctypes
        foreign_alias_headers foreigncache foreigntypes native_record_fields]])
    assign("", "artifacts", "abi binary_compatibility graphcodec incremental nominal_layout staticmetadata sha256")
    assign("", "backend", "coverage_backend coverage_lines coverage_runtime")
    assign("", "browser", [[browser_isolation browser_sdk browser_semantic_pack browser_stdlib
        browser_target browser_trace_map playground wasm_toolchain]])
    assign("", "packaging", [[asan_generated_c_context check_bundled_deps codecov_report dense_array_runtime
        installed_prefix libuv_build lpeglabel_build minicoro rockspec titan_install windows_publication]])
    assign("", "driver", [[compiler_environment compiler_io compiler_module_structure depfile doc_check
        driver path progress projectcache stdlib_compiler test_runner titanc_parallel titanc_root util]])
    assign("coder/", "driver", [[build_coordination build_scheduler compiler_build_scenarios documentation
        driver_flags folder_modules jobserver parallel_compilation test_root_discovery test_runner titanc_progress]])
    assign("coder/", "backend", [[adapter_registry_elimination backtrace call_input_roots codegen_determinism
        coverage_attribution gc_keep_alive line_directives lto native_coverage native_optional_storage
        native_symbol_names nominal_storage p22_compaction split_units stack_capacity stack_relocation]])
    assign("coder/", "artifacts", [[binary_compatibility incremental_compilation link_certification
        linked_provider_composition multi_module_grouping multi_module_libraries multi_module_path_runtime
        multi_module_path_stdlib native_inputs nominal_codec nominal_provider optional_metadata
        provider_link_pipeline so_import so_trace_names so_trace_names_stdlib source_import_local_visibility
        static_compiled_modules static_dynamic_facade static_protocol_mismatch]])
    for f in pairs(tracked) do
        if not owners[f] then
            if f:match("^spec/checker/") then owners[f] = "checker"
            elseif f:match("^spec/coder/browser_") then owners[f] = "browser"
            elseif f:match("^spec/coder/c_ffi") or f:match("^spec/coder/ffi_") or f:match("^spec/coder/foreign_") then
                owners[f] = "ffi"
            elseif f:match("^spec/coder/") then owners[f] = "execution"
            else error("unassigned file: " .. f) end
        end
    end
    return owners
end

local function listing(path, tracked)
    local cases = {}
    for raw in io.lines(path) do
        local line = raw:gsub("\r$", "")
        local file, n, title = line:match("^(spec/[^:]+_spec%.lua):(%d+): (.*)$")
        if file and tracked[file] then
            local c = { file = file, line = tonumber(n), title = title }
            check_case(c)
            cases[#cases + 1] = c
        else
            local c = assert(cases[#cases], "unexpected preamble in listing")
            c.title = c.title .. "\n" .. line
        end
    end
    return cases
end

-- Only the original Linux listing is reconstructed from console output. Other
-- hosts supply structured observations instead of platform-specific log text.
local function generate(root, input, output)
    assert(package.config:sub(1, 1) == "/", "generate the pinned Linux inventory on a POSIX host")
    local function quote(path) return "'" .. path:gsub("'", "'\\''") .. "'" end
    local function git(command)
        local p = assert(io.popen("git -C " .. quote(root) .. " " .. command))
        local result = p:read("a")
        assert(p:close(), "git failed: " .. command)
        return result
    end
    assert(git("rev-parse HEAD") == revision .. "\n" and git("diff --name-only HEAD -- spec titan-compiler") == "",
        "use a clean v0.6.7 checkout")
    local files = {}
    for f in git("ls-files 'spec/*_spec.lua'"):gmatch("[^\n]+") do files[#files + 1] = f end
    local ci = dofile(root .. "/spec/support/compiler_test_groups.lua")
    local inventory = assert(ci.load {
        discovered_files = files,
        read_file = function(path) return read(root .. "/" .. path) end,
    })
    local tracked = inventory.by_path
    for f in pairs(ci.EXCLUSIVE_SPECS) do assert(tracked[f], "unknown exclusive spec: " .. f) end
    local owners = suites(tracked)
    local cases = listing(input, tracked)
    local counts, locations, excess = summarize(cases)
    for _, f in ipairs(files) do assert(counts[f], "missing from listing: " .. f) end
    assert(os.execute("mkdir -- " .. quote(output)), "output directory must be new: " .. output)
    local csv <close> = assert(io.open(output .. "/inventory.csv", "wb"))
    local ledger <close> = assert(io.open(output .. "/cases.jsonl", "wb"))
    assert(csv:write(header, "\n"))
    for _, f in ipairs(files) do
        local row, ci_row = counts[f], tracked[f]
        local c_helper = read(root .. "/" .. f):find("compile_and_read_c", 1, true) ~= nil
        assert(csv:write(table.concat({ f, row.registrations, row.locations, ci_row.domain, owners[f],
            ci_row.stress and 1 or 0, ci_row.exclusive and 1 or 0, c_helper and 1 or 0, row.duplicate_excess }, ","), "\n"))
    end
    -- The field order and whitespace are part of the frozen JSONL export.
    local format = '{"baseline": "%s", "id": %s, "file": %s, "line": %d, "title": %s, "repeated_label": %s, ' ..
        '"domain": %s, "suite": %s, "stress_file": %s, "exclusive_file": %s, "fixture_key": null, ' ..
        '"status": "unreviewed", "replacement_ids": [], "preserved_observations": [], "evidence": [], "retirement_reason": null}\n'
    for c, first, last in groups(cases) do
        local prefix, row = id_prefix(c), tracked[c.file]
        for ordinal = 1, last - first + 1 do
            assert(ledger:write(format:format(revision, json.encode(prefix .. ordinal), json.encode(c.file), c.line,
                json.encode(c.title), tostring(first ~= last), json.encode(row.domain), json.encode(owners[c.file]),
                tostring(row.stress), tostring(row.exclusive))))
        end
    end
    assert(csv:flush())
    assert(ledger:flush())
    print(("%d spec files, %d registrations, %d locations, %d duplicate excess"):format(#files, #cases, locations, excess))
end

-- The baseline has only plain spec paths, identifiers and nonnegative counts;
-- reject other CSV shapes rather than quietly shifting columns.
local function inventory(path)
    local stream <close> = assert(io.open(path, "rb"))
    assert((stream:read("l") or ""):gsub("\r$", "") == header, "unexpected inventory header")
    local tracked = {}
    for line in stream:lines() do
        local file, count, locations, domain, suite, stress, exclusive, excess = line:match(
            "^(spec/[%w_/-]+_spec%.lua),(%d+),(%d+),(%w+),(%w+),([01]),([01]),[01],(%d+)\r?$")
        assert(file and not tracked[file], "invalid or duplicate inventory row: " .. line)
        tracked[file] = { registrations = tonumber(count), locations = tonumber(locations), domain = domain,
            suite = suite, stress = stress == "1", exclusive = exclusive == "1", duplicate_excess = tonumber(excess) }
    end
    assert(next(tracked), "empty inventory")
    return tracked
end

local function path_parts(path, windows)
    assert(text(path), "empty file name")
    if windows then path = path:gsub("\\", "/") end
    local anchor
    if windows then
        anchor = path:match("^%a:/") or path:match("^//[^/]+/[^/]+")
        assert(anchor or not path:match("^/") and not path:match("^%a:"), "incomplete Windows path: " .. path)
    else
        anchor = path:match("^/")
    end
    local parts = {}
    for part in path:sub(anchor and #anchor + 1 or 1):gmatch("[^/]+") do
        assert(part ~= "..", "parent component in path: " .. path)
        if part ~= "." then parts[#parts + 1] = part end
    end
    return anchor, parts
end

local function canonicalizer(lane)
    local windows = lane.host == "windows"
    local root, base = path_parts(lane.root, windows)
    assert(root, "checkout root must be absolute")
    local function same(a, b) return a == b or windows and a and a:lower() == b:lower() end
    return function(name)
        local anchor, parts = path_parts(name, windows)
        if not anchor then return table.concat(parts, "/") end
        assert(same(anchor, root), "outside checkout: " .. name)
        for i, part in ipairs(base) do assert(same(parts[i], part), "outside checkout: " .. name) end
        return table.concat(parts, "/", #base + 1)
    end
end

local function reconcile(tracked, lanes)
    local seen, cases, stats = {}, {}, {}
    for _, lane in ipairs(lanes) do
        local name = lane.lane
        assert(text(name) and not stats[name] and lane.baseline == revision, "invalid or duplicate lane: " .. tostring(name))
        assert(text(lane.host) and text(lane.profile) and text(lane.target), "missing lane provenance: " .. name)
        local canonical = canonicalizer(lane)
        local present = {}
        stats[name] = {}
        for _, c in ipairs(lane.cases) do
            local f = canonical(c.file)
            assert(tracked[f], "unknown spec: " .. f)
            check_case(c)
            local key, outcome = c.fixture_key, c.outcome
            if key == json.null then key = nil end
            assert(key == nil or text(key), "invalid fixture key: " .. f)
            if outcome == nil then outcome = "discovered" end
            assert(outcomes[outcome], "invalid outcome: " .. tostring(outcome))
            stats[name][outcome] = (stats[name][outcome] or 0) + 1
            cases[#cases + 1] = { file = f, line = c.line, title = c.title, lane = name, key = key }
            present[f], seen[f] = true, true
        end
        for path, reason in pairs(lane.empty) do
            local f = canonical(path)
            assert(tracked[f] and not present[f] and text(reason), "invalid zero-registration reason: " .. f)
            present[f] = true
        end
        for f in pairs(tracked) do assert(present[f], name .. " missing file: " .. f) end
    end
    for f in pairs(tracked) do assert(seen[f], "never registered: " .. f) end
    local pending, identified = json.array(), 0
    order_cases(cases)
    for c, first, last in groups(cases) do
        local counts, variants, missing, repeated = {}, {}, false, false
        for i = first, last do
            local name, key = cases[i].lane, cases[i].key
            counts[name] = (counts[name] or 0) + 1
            if counts[name] > 1 then repeated = true end
            if key then
                variants[key] = variants[key] or {}
                assert(not variants[key][name], ("duplicate fixture in %s: %s:%d"):format(name, c.file, c.line))
                variants[key][name] = true
            else
                missing = true
            end
        end
        if missing and (repeated or next(variants)) then
            pending[#pending + 1] = { file = c.file, line = c.line, title = c.title, multiplicity = counts }
        else
            identified = identified + (missing and 1 or size(variants))
        end
    end
    return { files = size(tracked), outcomes = stats, identified = identified, needs_fixture_review = pending }
end

local function audit(tracked, path)
    local cases = {}
    for line in io.lines(path) do
        local c = json.decode(line)
        local row = assert(tracked[c.file], "unknown ledger file: " .. tostring(c.file))
        check_case(c)
        assert(c.baseline == revision and c.domain == row.domain and c.suite == row.suite and
            c.stress_file == row.stress and c.exclusive_file == row.exclusive, "incorrect provenance: " .. c.file)
        cases[#cases + 1] = c
    end
    local counts, locations, excess = summarize(cases)
    for f, row in pairs(tracked) do
        local actual = assert(counts[f], "missing from ledger: " .. f)
        for _, field in ipairs { "registrations", "locations", "duplicate_excess" } do
            assert(actual[field] == row[field], "incorrect " .. field .. ": " .. f)
        end
    end
    local ids = {}
    for c, first, last in groups(cases) do
        local prefix = id_prefix(c)
        for i = first, last do
            local row = cases[i]
            assert(row.repeated_label == (first ~= last) and not ids[row.id], "incorrect or duplicate row: " .. tostring(row.id))
            ids[row.id] = true
        end
        for ordinal = 1, last - first + 1 do assert(ids[prefix .. ordinal], "missing ID: " .. prefix .. ordinal) end
    end
    local report = reconcile(tracked, { { baseline = revision, lane = "discovery", host = "linux",
        target = "native", profile = "production", root = "/checkout", cases = cases, empty = {} } })
    local unresolved = 0
    for _, row in ipairs(report.needs_fixture_review) do unresolved = unresolved + row.multiplicity.discovery end
    print(("%d spec files, %d listed, %d locations, %d duplicate excess; %d unique by site and title, %d registrations require fixture review")
        :format(report.files, #cases, locations, excess, report.identified, unresolved))
end

-- A sparse port register does not close obligations. Verify identities against
-- the frozen discovery register and actual runs against verbose Titan logs.
local function passed_tests(lines, path)
    local started, passed, total = {}, {}, nil
    for line in lines do
        local event, name = line:match("^%[%s*(%u+)%s*%]%s+(%S+)")
        if event == "RUN" then
            assert(not total and not started[name], path .. ": duplicate or late execution of " .. name)
            started[name] = true
        elseif event == "OK" then
            assert(not total and started[name] and not passed[name], path .. ": invalid success for " .. name)
            passed[name] = true
        elseif event == "PASSED" then
            assert(not total and tonumber(name), path .. ": invalid pass summary")
            total = tonumber(name)
        elseif event == "FAILED" or event == "SKIPPED" then
            error(path .. ": run contains " .. event)
        end
    end
    assert(total and total > 0 and total == size(started) and total == size(passed),
        path .. ": incomplete or empty run")
    return passed
end

local function nonempty(items, context)
    assert(getmetatable(items) == getmetatable(json.array()) and #items > 0, "expected nonempty array: " .. context)
    return items
end

local function port(row, original, fixtures, logs)
    local id = row.id
    for _, field in ipairs { "baseline", "file", "line", "title", "repeated_label", "domain", "suite",
        "stress_file", "exclusive_file" } do
        assert(row[field] == original[field], "changed " .. field .. ": " .. id)
    end
    assert(original.baseline == revision and original.status == "unreviewed", "invalid baseline: " .. id)
    if row.repeated_label then
        local key = row.fixture_key
        assert(text(key), "missing fixture key: " .. id)
        local group = id_prefix(row)
        fixtures[group] = fixtures[group] or {}
        assert(not fixtures[group][key], "duplicate fixture key: " .. id)
        fixtures[group][key] = true
    else
        assert(row.fixture_key == original.fixture_key, "changed fixture key: " .. id)
    end
    -- A request is for reviewer adjudication, never a pass. A port may also
    -- document a defunct subassertion while proving the retained behavior.
    if row.status == "retirement_requested" then
        assert(text(row.retirement_reason), "missing retirement reason: " .. id)
        for _, field in ipairs { "replacement_ids", "preserved_observations", "evidence" } do
            assert(getmetatable(row[field]) == getmetatable(json.array()) and #row[field] == 0,
                "retirement request contains execution claims: " .. id)
        end
        return
    end
    assert(row.status == "ported" and (row.retirement_reason == json.null or text(row.retirement_reason)),
        "invalid port status: " .. id)
    for _, observation in ipairs(nonempty(row.preserved_observations, id)) do
        assert(text(observation), "empty observation: " .. id)
    end
    local replacements = {}
    for _, name in ipairs(nonempty(row.replacement_ids, id)) do
        assert(text(name) and not replacements[name], "invalid or duplicate replacement: " .. id)
        replacements[name] = {}
    end
    for _, run in ipairs(nonempty(row.evidence, id)) do
        local name, path = run.replacement_id, run.log
        local lanes = assert(replacements[name], "unknown replacement in evidence: " .. id)
        assert(text(run.host) and text(run.arch) and text(run.target) and text(run.profile) and text(run.runner)
            and text(path) and run.outcome == "passed", "missing provenance or unsuccessful result: " .. id)
        local lane = json.encode({ run.host, run.arch, run.target, run.profile, run.runner })
        assert(not lanes[lane], "duplicate evidence lane: " .. id)
        lanes[lane] = true
        if not logs[path] then
            logs[path] = { lane = lane, passed = passed_tests(io.lines(path), path) }
        end
        assert(logs[path].lane == lane, "one log assigned to multiple lanes: " .. path)
        assert(logs[path].passed[name], "missing " .. name .. " in " .. path)
    end
    for name, lanes in pairs(replacements) do assert(next(lanes), "missing evidence: " .. name) end
end

local function annotations(baseline, path)
    local rows, fixtures, logs, retirements = {}, {}, {}, 0
    for line in io.lines(path) do
        local row = json.decode(line)
        assert(text(row.id) and not rows[row.id], "missing or duplicate annotation ID: " .. tostring(row.id))
        rows[row.id] = row
    end
    local count = size(rows)
    assert(count > 0, "empty annotation register")
    for line in io.lines(baseline) do
        local original = json.decode(line)
        local row = rows[original.id]
        if row then
            port(row, original, fixtures, logs)
            if row.status == "retirement_requested" then retirements = retirements + 1 end
            rows[original.id] = nil
        end
    end
    assert(not next(rows), "unknown annotation ID: " .. tostring(next(rows)))
    print(("%d ported registrations, %d verified run logs, %d retirement requests")
        :format(count - retirements, size(logs), retirements))
end

local function self_test()
    local a, b = "spec/a_spec.lua", "spec/b_spec.lua"
    local function case(file, key, outcome)
        return { file = file, line = 14, title = "two\nlines", fixture_key = key, outcome = outcome }
    end
    local function lane(name, host, root, cases, empty)
        return { baseline = revision, lane = name, host = host, target = "browser", profile = "validation",
            root = root, cases = cases, empty = empty }
    end
    local x, y = case(a, "x"), case(a, "y")
    local function unix(cases, empty)
        return lane("one", "linux", "/repo", cases, empty or { [b] = "Windows only" })
    end
    local win = lane("two", "windows", [[C:\src]], { case([[c:\SRC\spec\a_spec.lua]], "y"), x, case(b, nil, "unavailable") }, {})
    local function run(...) return reconcile({ [a] = true, [b] = true }, { ... }) end
    local linux = unix({ x, y })
    local report = run(linux, win)
    assert(report.identified == 3 and report.outcomes.two.unavailable == 1 and report.outcomes.one.discovered == 2)
    assert(json.encode(report) == json.encode(run(unix({ y, x }), win)), "discovery order mattered")
    local pending = run(unix({ case(a), case(a, json.null) }), win).needs_fixture_review
    assert(#pending == 1 and pending[1].multiplicity.one == 2 and pending[1].title == "two\nlines")
    local function reject(...) assert(not pcall(run, ...), "bad manifest accepted") end
    reject(linux)
    reject(unix({ x }, {}), win)
    reject(linux, linux)
    reject(unix({ x, x }), win)
    reject(unix({ case("../" .. a) }), win)
    reject(unix({ case("/repo2/" .. a) }), win)
    reject(unix({ case(a, " ") }), win)
    reject(unix({ x }, { [a] = "conflict", [b] = "Windows only" }), win)
    reject(unix({ case(a, "x", "success") }), win)
    local function parse(log) return passed_tests(log:gmatch("[^\n]+"), "synthetic") end
    local ran = "[ RUN      ] unit.test_one\n[       OK ] unit.test_one (0.05 ms)\n"
    local summary = "[  PASSED  ] 1 test.\n"
    assert(parse(ran .. summary)["unit.test_one"])
    for _, bad in ipairs { ran, summary, ran .. ran .. summary, ran .. "[  FAILED  ] unit.test_two\n" .. summary } do
        assert(not pcall(parse, bad), "bad run log accepted")
    end
    print("Synthetic lane checks passed: paths, multiline title, variants, order, missing, zero, duplicate, unavailable")
end

if #arg == 1 and arg[1] == "--self-test" then
    self_test()
elseif #arg == 4 and arg[1] == "--generate" then
    generate(arg[2], arg[3], arg[4])
elseif #arg == 3 and arg[1] == "--annotations" then
    annotations(arg[2], arg[3])
elseif #arg == 3 and arg[2] == "--ledger" then
    audit(inventory(arg[1]), arg[3])
elseif #arg >= 2 then
    local lanes = {}
    for i = 2, #arg do
        local lane = json.decode(read(arg[i]))
        assert(getmetatable(lane.cases) == getmetatable(json.array()) and type(lane.empty) == "table" and
            not getmetatable(lane.empty), "expected cases array and empty object: " .. arg[i])
        lanes[#lanes + 1] = lane
    end
    local report = reconcile(inventory(arg[1]), lanes)
    print(json.encode(report, { indent = 2 }))
    if #report.needs_fixture_review > 0 then os.exit(2) end
else
    error("usage: test_migration.lua --self-test | --generate CHECKOUT LISTING NEW_DIRECTORY | --annotations CASES.jsonl PORTS.jsonl | inventory.csv {--ledger cases.jsonl | LANE...}", 0)
end
