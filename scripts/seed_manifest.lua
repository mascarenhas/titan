-- Produce or check the ABI 3 seed before a compiler or its Lua support DSO
-- exists. LuaFileSystem supplies directory and link information only.
-- lua scripts/seed_manifest.lua create|verify BUNDLE MANIFEST [EXPECTED_SHA256]
local M = {}
local function need_lfs()
    return require "lfs"
end

-- FIPS 180-4 SHA-256, streaming over 64 KiB reads. Keep the input outside
-- the old compiler's module path and allocate no second copy of the image.
local K = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
}
local mask = 0xffffffff
local function rotate(x, n)
    return ((x >> n) | (x << (32 - n))) & mask
end

local function sha256(input)
    local state = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 }
    local w, length = {}, 0
    local function blocks(bytes)
        for pos = 1, #bytes, 64 do
            for i = 1, 16 do w[i] = string.unpack(">I4", bytes, pos + 4 * (i - 1)) end
            for i = 17, 64 do
                local x, y = w[i - 15], w[i - 2]
                local s0 = rotate(x, 7) ~ rotate(x, 18) ~ (x >> 3)
                local s1 = rotate(y, 17) ~ rotate(y, 19) ~ (y >> 10)
                w[i] = (s0 + w[i - 16] + s1 + w[i - 7]) & mask
            end
            local a,b,c,d,e,f,g,h = table.unpack(state)
            for i = 1, 64 do
                local sum1 = rotate(e, 6) ~ rotate(e, 11) ~ rotate(e, 25)
                local sum0 = rotate(a, 2) ~ rotate(a, 13) ~ rotate(a, 22)
                local t1 = h + sum1 + ((e & f) ~ (~e & g)) + K[i] + w[i]
                local t2 = sum0 + ((a & b) ~ (a & c) ~ (b & c))
                h,g,f,e,d,c,b,a = g,f,e,(d + t1) & mask,c,b,a,(t1 + t2) & mask
            end
            state[1], state[2] = (state[1] + a) & mask, (state[2] + b) & mask
            state[3], state[4] = (state[3] + c) & mask, (state[4] + d) & mask
            state[5], state[6] = (state[5] + e) & mask, (state[6] + f) & mask
            state[7], state[8] = (state[7] + g) & mask, (state[8] + h) & mask
        end
    end
    local tail = ""
    if type(input) == "string" then
        length = #input
        blocks(input:sub(1, length - length % 64))
        tail = input:sub(length - length % 64 + 1)
    else
        while true do
            local data, err = input:read(65536)
            assert(not err, err)
            if not data then break end
            length = length + #data
            if #tail > 0 then data = tail .. data end
            local n = #data - #data % 64
            blocks(n == #data and data or data:sub(1, n))
            tail = data:sub(n + 1)
        end
    end
    blocks(tail .. "\128" .. string.rep("\0", (55 - #tail) % 64) .. string.pack(">I8", length * 8))
    return ("%08x"):rep(8):format(table.unpack(state)), length
end

-- The offline S0 mirror must also work before the support DSO is built.
M.sha256 = sha256

local function directory(path)
    local lfs = need_lfs()
    local old = assert(lfs.currentdir())
    assert(lfs.chdir(path))
    local absolute = assert(lfs.currentdir())
    assert(lfs.chdir(old))
    return (absolute:gsub("\\", "/"))
end

local function outside(bundle, filename)
    local lfs = need_lfs()
    assert(lfs.symlinkattributes(bundle, "mode") == "directory", "seed bundle is not a directory")
    local root = directory(bundle) .. "/"
    local parent = directory(filename:match("^(.*[/\\])[^/\\]+$") or ".") .. "/"
    if package.config:sub(1, 1) == "\\" then root, parent = root:lower(), parent:lower() end
    assert(parent:sub(1, #root) ~= root, "seed manifest must be outside the bundle")
    local info = lfs.symlinkattributes(filename)
    assert(not info or (info.mode == "file" and info.nlink == 1), "invalid seed manifest file")
end

local function before(a, b)
    for i = 1, math.min(#a, #b) do
        local x, y = a:byte(i), b:byte(i)
        if x ~= y then return x < y end
    end
    return #a < #b
end

-- A narrow portable path alphabet also gives the JSON writer one spelling per
-- input: there are no alternate escapes, host separators or locale ordering.
local function manifest(bundle)
    local lfs = need_lfs()
    local files, seen = {}, {}
    local function visit(prefix)
        local count = 0
        for name in lfs.dir(bundle .. "/" .. prefix) do
            if name ~= "." and name ~= ".." then
                count = count + 1
                local path = prefix .. name
                assert(name:match("^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$") and not name:match("%.$")
                    and #path <= 1024 and not seen[path:lower()], "invalid seed asset name: " .. path)
                seen[path:lower()] = true
                local full = bundle .. "/" .. path
                local info = assert(lfs.symlinkattributes(full))
                if info.mode == "directory" then
                    visit(path .. "/")
                else
                    assert(info.mode == "file" and info.nlink == 1, "not an ordinary seed asset: " .. path)
                    assert(#files < 65535, "too many seed assets")
                    files[#files + 1] = path
                end
            end
        end
        assert(count > 0, "empty seed directory: " .. prefix)
    end
    visit("")
    table.sort(files, before)
    local required = { ["compiler.mjs"] = true, ["compiler.wasm"] = true, ["compiler.wasm.trace.gz"] = true }
    local rows = {}
    for i, path in ipairs(files) do
        local file <close> = assert(io.open(bundle .. "/" .. path, "rb"))
        local digest, n = sha256(file)
        if required[path] then
            assert(n > 0, "empty seed asset: " .. path)
            required[path] = nil
        end
        rows[i] = ('{"name":"%s","bytes":%d,"sha256":"%s"}'):format(path, n, digest)
    end
    local missing = next(required)
    if missing then error("missing seed asset: " .. missing) end
    return '{"format":1,"compiler":"0.7.0","abi":3,"protocols":["TPK1","TCQ6","TLE2","TLK2"],"files":[' ..
        table.concat(rows, ",") .. "]}\n"
end

function M.create(bundle, filename)
    outside(bundle, filename)
    local data = manifest(bundle)
    local file <close> = assert(io.open(filename, "wb"))
    assert(file:write(data))
    assert(file:flush())
    return (sha256(data))
end

function M.verify(bundle, filename, expected)
    outside(bundle, filename)
    local file <close> = assert(io.open(filename, "rb"))
    local data = assert(file:read("a"))
    local digest = sha256(data)
    assert(not expected or expected == digest, "seed manifest digest mismatch")
    -- Recompute the canonical inventory from files rather than interpreting
    -- any untrusted manifest path as a filename or evaluating a Lua chunk.
    assert(data == manifest(bundle), "seed inventory or asset digest mismatch")
    return digest
end

local action, bundle, filename, expected = ...
if action == "scripts.seed_manifest" or action == "seed_manifest" then return M end
assert(bundle and filename and select("#", ...) <= 4 and
       (action == "verify" or (action == "create" and not expected)),
       "usage: lua scripts/seed_manifest.lua create|verify BUNDLE MANIFEST [EXPECTED_SHA256]")
print(M[action](bundle, filename, expected))
