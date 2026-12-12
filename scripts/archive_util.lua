-- Pure-Lua 5.5 archive and digest helpers for repository scripts:
-- CRC32, SHA-1 (for Git blob hashes), RFC 1951 DEFLATE inflate, ZIP reader/writer,
-- USTAR tar reader/writer, and deterministic gzip-9 writer.
local M = {}

local MASK32 = 0xffffffff

-- Write `data` to `path` checking open, write, and close errors.
-- Never unlinks `path` on failure; callers that own a newly created temp file
-- are responsible for removing it on error.
function M.write_file_checked(path, data)
    local f, err = io.open(path, "wb")
    if not f then error("cannot open " .. path .. ": " .. tostring(err), 0) end
    local ok_w, werr = f:write(data)
    local ok_c, cerr = f:close()
    if not ok_w then
        error("cannot write " .. path .. ": " .. tostring(werr), 0)
    end
    if not ok_c then
        error("cannot close " .. path .. ": " .. tostring(cerr), 0)
    end
end

-- CRC32 (IEEE 802.3, polynomial 0xedb88320) ----------------------------------

local CRC32_TABLE = {}
for i = 0, 255 do
    local c = i
    for _ = 1, 8 do
        if (c & 1) ~= 0 then
            c = 0xedb88320 ~ (c >> 1)
        else
            c = c >> 1
        end
    end
    CRC32_TABLE[i] = c
end

function M.crc32(data)
    local c = MASK32
    local tbl = CRC32_TABLE
    local byte = string.byte
    for i = 1, #data do
        c = tbl[(c ~ byte(data, i)) & 0xff] ~ (c >> 8)
    end
    return (c ~ MASK32) & MASK32
end

-- SHA-1 (FIPS 180-4, for Git blob verification) ------------------------------

local function rotl32(v, n)
    return ((v << n) | (v >> (32 - n))) & MASK32
end

function M.sha1_hex(message)
    local byte_len = #message
    local bit_len = byte_len * 8
    local high = (bit_len >> 32) & MASK32
    local low = bit_len & MASK32
    local pad = (56 - ((byte_len + 1) % 64)) % 64
    message = message .. "\128" .. string.rep("\0", pad) .. string.pack(">I4I4", high, low)

    local h0 = 0x67452301
    local h1 = 0xefcdab89
    local h2 = 0x98badcfe
    local h3 = 0x10325476
    local h4 = 0xc3d2e1f0
    local w = {}
    local unpack = string.unpack

    for offset = 1, #message, 64 do
        for i = 0, 15 do
            w[i] = unpack(">I4", message, offset + i * 4)
        end
        for i = 16, 79 do
            w[i] = rotl32(w[i - 3] ~ w[i - 8] ~ w[i - 14] ~ w[i - 16], 1)
        end
        local a, b, c, d, e = h0, h1, h2, h3, h4
        for i = 0, 79 do
            local f, k
            if i < 20 then
                f = (b & c) | ((~b) & d)
                k = 0x5a827999
            elseif i < 40 then
                f = b ~ c ~ d
                k = 0x6ed9eba1
            elseif i < 60 then
                f = (b & c) | (b & d) | (c & d)
                k = 0x8f1bbcdc
            else
                f = b ~ c ~ d
                k = 0xca62c1d6
            end
            local temp = (rotl32(a, 5) + f + e + k + w[i]) & MASK32
            e = d
            d = c
            c = rotl32(b, 30)
            b = a
            a = temp
        end
        h0 = (h0 + a) & MASK32
        h1 = (h1 + b) & MASK32
        h2 = (h2 + c) & MASK32
        h3 = (h3 + d) & MASK32
        h4 = (h4 + e) & MASK32
    end
    return string.format("%08x%08x%08x%08x%08x", h0, h1, h2, h3, h4)
end

function M.git_blob_id(data)
    return M.sha1_hex("blob " .. tostring(#data) .. "\0" .. data)
end

-- RFC 1951 raw DEFLATE inflater ----------------------------------------------

local LEN_BASE = {
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
}
local LEN_EXTRA = {
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
}
local DIST_BASE = {
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
}
local DIST_EXTRA = {
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
}
local CL_ORDER = { 16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15 }

local function build_huffman(lengths, count)
    local max_bits = 0
    local bl_count = {}
    for i = 0, 15 do bl_count[i] = 0 end
    for i = 0, count - 1 do
        local l = lengths[i] or 0
        if l > 0 then
            bl_count[l] = bl_count[l] + 1
            if l > max_bits then max_bits = l end
        end
    end
    if max_bits == 0 then
        return { max_bits = 1, table = {} }
    end
    local next_code = {}
    local code = 0
    for bits = 1, max_bits do
        code = (code + bl_count[bits - 1]) << 1
        next_code[bits] = code
    end
    local size = 1 << max_bits
    local tbl = {}
    for sym = 0, count - 1 do
        local l = lengths[sym] or 0
        if l > 0 then
            local c = next_code[l]
            next_code[l] = c + 1
            -- Reverse the l bits for LSB-first lookup.
            local rev = 0
            local tmp = c
            for _ = 1, l do
                rev = (rev << 1) | (tmp & 1)
                tmp = tmp >> 1
            end
            local entry = (sym << 5) | l
            local step = 1 << l
            for idx = rev, size - 1, step do
                tbl[idx] = entry
            end
        end
    end
    return { max_bits = max_bits, mask = size - 1, table = tbl }
end

local FIXED_LIT_TREE, FIXED_DIST_TREE
do
    local lit = {}
    for i = 0, 143 do lit[i] = 8 end
    for i = 144, 255 do lit[i] = 9 end
    for i = 256, 279 do lit[i] = 7 end
    for i = 280, 287 do lit[i] = 8 end
    FIXED_LIT_TREE = build_huffman(lit, 288)
    local dist = {}
    for i = 0, 31 do dist[i] = 5 end
    FIXED_DIST_TREE = build_huffman(dist, 32)
end

function M.inflate_raw(src, start_pos, comp_size)
    local pos = start_pos or 1
    local limit = comp_size and (pos + comp_size - 1) or #src
    local bitbuf = 0
    local bitcnt = 0
    local byte = string.byte
    local char = string.char

    local function ensure(n)
        while bitcnt < n do
            if pos > limit then error("deflate: unexpected end of compressed data", 0) end
            bitbuf = bitbuf | (byte(src, pos) << bitcnt)
            bitcnt = bitcnt + 8
            pos = pos + 1
        end
    end

    local function read_bits(n)
        if n == 0 then return 0 end
        ensure(n)
        local v = bitbuf & ((1 << n) - 1)
        bitbuf = bitbuf >> n
        bitcnt = bitcnt - n
        return v
    end

    local function decode_sym(tree)
        local mb = tree.max_bits
        while bitcnt < mb and pos <= limit do
            bitbuf = bitbuf | (byte(src, pos) << bitcnt)
            bitcnt = bitcnt + 8
            pos = pos + 1
        end
        local entry = tree.table[bitbuf & tree.mask]
        if not entry then error("deflate: invalid Huffman code", 0) end
        local bits = entry & 31
        if bits > bitcnt then error("deflate: truncated Huffman code", 0) end
        bitbuf = bitbuf >> bits
        bitcnt = bitcnt - bits
        return entry >> 5
    end

    -- Bounded 32 KiB sliding window + 4 KiB string chunk flusher so pure-Lua
    -- inflate never allocates one numeric table element per output byte.
    local WIN_MASK = 32767
    local win = {}
    local total_out = 0
    local chunk_buf = {}
    local chunk_n = 0
    local chunks = {}

    local function emit_byte(b)
        total_out = total_out + 1
        win[total_out & WIN_MASK] = b
        chunk_n = chunk_n + 1
        chunk_buf[chunk_n] = b
        if chunk_n == 4096 then
            chunks[#chunks + 1] = char(table.unpack(chunk_buf, 1, 4096))
            chunk_n = 0
        end
    end

    local bfinal = 0
    while bfinal == 0 do
        bfinal = read_bits(1)
        local btype = read_bits(2)
        if btype == 0 then
            local drop = bitcnt & 7
            bitbuf = bitbuf >> drop
            bitcnt = bitcnt - drop
            local avail_bytes = bitcnt // 8
            pos = pos - avail_bytes
            bitbuf = 0
            bitcnt = 0
            if pos + 3 > limit then error("deflate: truncated stored block header", 0) end
            local len, nlen = string.unpack("<I2I2", src, pos)
            pos = pos + 4
            if ((len ~ nlen) & 0xffff) ~= 0xffff then
                error("deflate: invalid stored block length complement", 0)
            end
            if pos + len - 1 > limit then error("deflate: truncated stored block", 0) end
            for i = pos, pos + len - 1 do
                emit_byte(byte(src, i))
            end
            pos = pos + len
        elseif btype == 1 or btype == 2 then
            local lit_tree, dist_tree
            if btype == 1 then
                lit_tree, dist_tree = FIXED_LIT_TREE, FIXED_DIST_TREE
            else
                local hlit = read_bits(5) + 257
                local hdist = read_bits(5) + 1
                local hclen = read_bits(4) + 4
                local cl_lens = {}
                for i = 1, hclen do
                    cl_lens[CL_ORDER[i]] = read_bits(3)
                end
                local cl_tree = build_huffman(cl_lens, 19)
                local total = hlit + hdist
                local lens = {}
                local idx = 0
                while idx < total do
                    local sym = decode_sym(cl_tree)
                    if sym < 16 then
                        lens[idx] = sym
                        idx = idx + 1
                    elseif sym == 16 then
                        if idx == 0 then error("deflate: repeat code at start", 0) end
                        local rep = read_bits(2) + 3
                        local prev = lens[idx - 1]
                        for _ = 1, rep do
                            lens[idx] = prev
                            idx = idx + 1
                        end
                    elseif sym == 17 then
                        local rep = read_bits(3) + 3
                        for _ = 1, rep do
                            lens[idx] = 0
                            idx = idx + 1
                        end
                    elseif sym == 18 then
                        local rep = read_bits(7) + 11
                        for _ = 1, rep do
                            lens[idx] = 0
                            idx = idx + 1
                        end
                    else
                        error("deflate: invalid code-length symbol", 0)
                    end
                end
                if idx ~= total then error("deflate: code-length overrun", 0) end
                local lit_lens = {}
                for i = 0, hlit - 1 do lit_lens[i] = lens[i] end
                local dist_lens = {}
                for i = 0, hdist - 1 do dist_lens[i] = lens[hlit + i] end
                lit_tree = build_huffman(lit_lens, hlit)
                dist_tree = build_huffman(dist_lens, hdist)
            end

            while true do
                local sym = decode_sym(lit_tree)
                if sym < 256 then
                    emit_byte(sym)
                elseif sym == 256 then
                    break
                elseif sym <= 285 then
                    local li = sym - 256
                    local length = LEN_BASE[li] + read_bits(LEN_EXTRA[li])
                    local dsym = decode_sym(dist_tree)
                    if dsym > 29 then error("deflate: invalid distance symbol", 0) end
                    local dist = DIST_BASE[dsym + 1] + read_bits(DIST_EXTRA[dsym + 1])
                    if dist > total_out or dist > 32768 then
                        error("deflate: distance beyond output start", 0)
                    end
                    for _ = 1, length do
                        emit_byte(win[(total_out - dist + 1) & WIN_MASK])
                    end
                else
                    error("deflate: invalid literal/length symbol", 0)
                end
            end
        else
            error("deflate: invalid block type 3", 0)
        end
    end

    if chunk_n > 0 then
        chunks[#chunks + 1] = char(table.unpack(chunk_buf, 1, chunk_n))
    end
    return table.concat(chunks)
end

-- ZIP reader and stored-ZIP writer -------------------------------------------

local function find_eocd(data)
    local len = #data
    if len < 22 then return nil, "File is not a zip file" end
    local min_pos = math.max(1, len - 22 - 65535 + 1)
    for pos = len - 21, min_pos, -1 do
        if data:byte(pos) == 0x50 and data:byte(pos + 1) == 0x4b
            and data:byte(pos + 2) == 0x05 and data:byte(pos + 3) == 0x06 then
            local comment_len = string.unpack("<I2", data, pos + 20)
            if pos + 21 + comment_len == len then
                return pos
            end
        end
    end
    return nil, "File is not a zip file"
end

-- Optional fast inflate via system `gzip -dc` for very large entries (e.g., Chrome binary).
local function inflate_via_gzip(comp_bytes, crc, uncomp_size, gzip_cmd, tmp_prefix)
    local gz_path = tmp_prefix .. ".gz"
    local out_path = tmp_prefix .. ".out"
    local payload = "\31\139\8\0\0\0\0\0\0\255" .. comp_bytes ..
        string.pack("<I4I4", crc, uncomp_size & MASK32)
    local ok_w, werr = pcall(M.write_file_checked, gz_path, payload)
    if not ok_w then
        os.remove(gz_path)
        error(werr, 0)
    end
    local ok = os.execute(string.format("%s -dc '%s' > '%s'",
        gzip_cmd or "gzip", gz_path:gsub("'", "'\\''"), out_path:gsub("'", "'\\''")))
    os.remove(gz_path)
    if not ok then
        os.remove(out_path)
        error("gzip -dc failed on deflated ZIP entry", 0)
    end
    local of, oerr = io.open(out_path, "rb")
    if not of then
        os.remove(out_path)
        error("cannot read inflated ZIP entry: " .. tostring(oerr), 0)
    end
    local result = of:read("a")
    local ok_c = of:close()
    os.remove(out_path)
    if result == nil or not ok_c then
        error("failed reading inflated ZIP entry", 0)
    end
    return result
end

function M.read_zip(data, opts)
    local eocd, err = find_eocd(data)
    if not eocd then error(err, 0) end
    local _, _, _, total_entries, cd_size, cd_offset = string.unpack("<I2I2I2I2I4I4", data, eocd + 4)
    if total_entries == 0xffff or cd_size == 0xffffffff or cd_offset == 0xffffffff then
        error("ZIP64 archives are not supported", 0)
    end
    local pos = cd_offset + 1
    local cd_end = cd_offset + cd_size
    if cd_end > #data then error("truncated ZIP central directory", 0) end

    local gzip_threshold = opts and opts.gzip_threshold or nil
    local gzip_cmd = opts and opts.gzip_cmd or "gzip"
    local tmp_prefix = opts and opts.tmp_prefix or nil

    local entries = {}
    for idx = 1, total_entries do
        if pos + 45 > #data or data:sub(pos, pos + 3) ~= "PK\1\2" then
            error("corrupt ZIP central directory entry", 0)
        end
        local _, _, _, method, _, _, crc, comp_size, uncomp_size,
              name_len, extra_len, comment_len, _, _, ext_attr, local_offset =
            string.unpack("<I2I2I2I2I2I2I4I4I4I2I2I2I2I2I4I4", data, pos + 4)
        local name = data:sub(pos + 46, pos + 45 + name_len)
        pos = pos + 46 + name_len + extra_len + comment_len

        local lpos = local_offset + 1
        if lpos + 29 > #data or data:sub(lpos, lpos + 3) ~= "PK\3\4" then
            error("corrupt ZIP local file header for " .. name, 0)
        end
        local l_name_len, l_extra_len = string.unpack("<I2I2", data, lpos + 26)
        local data_start = lpos + 30 + l_name_len + l_extra_len
        if data_start + comp_size - 1 > #data then
            error("truncated ZIP entry data for " .. name, 0)
        end

        local entry = {
            name = name,
            is_dir = name:sub(-1) == "/",
            method = method,
            crc32 = crc,
            file_size = uncomp_size,
            comp_size = comp_size,
            external_attr = ext_attr,
            data_start = data_start,
        }
        function entry:read()
            local result
            local crc_verified = false
            if self.method == 0 then
                result = data:sub(self.data_start, self.data_start + self.comp_size - 1)
            elseif self.method == 8 then
                if gzip_threshold and tmp_prefix and self.comp_size >= gzip_threshold then
                    local comp = data:sub(self.data_start, self.data_start + self.comp_size - 1)
                    result = inflate_via_gzip(comp, self.crc32, self.file_size, gzip_cmd,
                        tmp_prefix .. "-" .. tostring(idx))
                    -- gzip -dc already verified the RFC 1952 CRC32 and ISIZE trailer.
                    crc_verified = true
                else
                    result = M.inflate_raw(data, self.data_start, self.comp_size)
                end
            else
                error("unsupported ZIP compression method " .. tostring(self.method) .. " for " .. self.name, 0)
            end
            if #result ~= self.file_size then
                error("ZIP size mismatch for " .. self.name, 0)
            end
            if not crc_verified and M.crc32(result) ~= self.crc32 then
                error("ZIP CRC32 mismatch for " .. self.name, 0)
            end
            return result
        end
        entries[#entries + 1] = entry
    end
    return entries
end

-- Deterministic ZIP writer supporting stored (method 0) and pre-deflated (method 8,
-- with `rec.comp_data` and `rec.method = 8`) entries.
function M.write_stored_zip(records)
    local chunks = {}
    local cd = {}
    local offset = 0
    for i = 1, #records do
        local rec = records[i]
        local name = rec.name
        local data = rec.data or ""
        local method = rec.method or 0
        local body = (method == 8 and rec.comp_data) or data
        local ext_attr = rec.external_attr
        if ext_attr == nil then
            ext_attr = (name:sub(-1) == "/" and 0x41ed or 0x81a4) << 16
        end
        local crc = M.crc32(data)
        local uncomp_size = #data
        local comp_size = #body
        local local_hdr = "PK\3\4" .. string.pack("<I2I2I2I2I2I4I4I4I2I2",
            20, 0, method, 0, 0, crc, comp_size, uncomp_size, #name, 0) .. name
        chunks[#chunks + 1] = local_hdr
        chunks[#chunks + 1] = body
        cd[#cd + 1] = "PK\1\2" .. string.pack("<I2I2I2I2I2I2I4I4I4I2I2I2I2I2I4I4",
            (3 << 8) | 20, 20, 0, method, 0, 0, crc, comp_size, uncomp_size, #name, 0, 0, 0, 0, ext_attr, offset) .. name
        offset = offset + #local_hdr + comp_size
    end
    local cd_bytes = table.concat(cd)
    local eocd = "PK\5\6" .. string.pack("<I2I2I2I2I4I4I2",
        0, 0, #records, #records, #cd_bytes, offset, 0)
    chunks[#chunks + 1] = cd_bytes
    chunks[#chunks + 1] = eocd
    return table.concat(chunks)
end

-- Extract raw RFC 1951 DEFLATE bytes from system `gzip -n -9` (for independent
-- compressed ZIP fixtures without depending on Python or `zip`).
function M.deflate_via_gzip(raw_bytes, tmp_dir, proc)
    local gz = M.gzip_deterministic(raw_bytes, tmp_dir, proc)
    return gz:sub(11, #gz - 8)
end

-- Deterministic USTAR tar writer & reader ------------------------------------

local function octal_field(value, width)
    return string.format("%0" .. tostring(width - 1) .. "o\0", value)
end

local function split_ustar_name(path)
    if #path <= 100 then return path, "" end
    local best_slash
    for i = 1, #path do
        if path:byte(i) == 47 then
            local pfx = i - 1
            local name_len = #path - i
            if pfx <= 155 and name_len <= 100 and name_len > 0 then
                best_slash = i
            end
        end
    end
    if not best_slash then
        error("tar member path exceeds USTAR limit: " .. path, 0)
    end
    return path:sub(best_slash + 1), path:sub(1, best_slash - 1)
end

local function pad_right(s, width)
    if #s > width then error("USTAR field overflow: " .. s, 0) end
    return s .. string.rep("\0", width - #s)
end

function M.write_ustar_tar(payloads)
    local names = {}
    for k in pairs(payloads) do names[#names + 1] = k end
    table.sort(names)

    local parts = {}
    for i = 1, #names do
        local full = names[i]
        local data = payloads[full]
        local name, prefix = split_ustar_name(full)
        local before_cksum =
            pad_right(name, 100) ..
            octal_field(tonumber("644", 8), 8) ..
            octal_field(0, 8) ..
            octal_field(0, 8) ..
            octal_field(#data, 12) ..
            octal_field(0, 12)
        local after_cksum =
            "0" .. -- regular file
            string.rep("\0", 100) .. -- linkname
            "ustar\0" .. "00" ..
            string.rep("\0", 32) .. -- uname
            string.rep("\0", 32) .. -- gname
            octal_field(0, 8) .. -- devmajor
            octal_field(0, 8) .. -- devminor
            pad_right(prefix, 155) ..
            string.rep("\0", 12)
        local raw = before_cksum .. "        " .. after_cksum
        assert(#raw == 512)
        local sum = 0
        for b = 1, 512 do sum = sum + raw:byte(b) end
        local header = before_cksum .. string.format("%06o\0 ", sum) .. after_cksum
        assert(#header == 512)
        parts[#parts + 1] = header
        parts[#parts + 1] = data
        local rem = #data % 512
        if rem ~= 0 then
            parts[#parts + 1] = string.rep("\0", 512 - rem)
        end
    end
    parts[#parts + 1] = string.rep("\0", 1024)
    return table.concat(parts)
end

local function cstr(s)
    local z = s:find("\0", 1, true)
    return z and s:sub(1, z - 1) or s
end

local function parse_octal(s)
    local trimmed = cstr(s):match("^%s*(.-)%s*$")
    if trimmed == "" then return 0 end
    return tonumber(trimmed, 8) or 0
end

function M.read_ustar_tar(tar_bytes)
    local entries = {}
    local pos = 1
    local len = #tar_bytes
    local pax_path = nil
    while pos + 511 <= len do
        local hdr = tar_bytes:sub(pos, pos + 511)
        if hdr == string.rep("\0", 512) then break end
        pos = pos + 512
        local name = cstr(hdr:sub(1, 100))
        local mode = parse_octal(hdr:sub(101, 108))
        local uid = parse_octal(hdr:sub(109, 116))
        local gid = parse_octal(hdr:sub(117, 124))
        local size = parse_octal(hdr:sub(125, 136))
        local mtime = parse_octal(hdr:sub(137, 148))
        local typeflag = hdr:sub(157, 157)
        local uname = cstr(hdr:sub(266, 297))
        local gname = cstr(hdr:sub(298, 329))
        local prefix = cstr(hdr:sub(346, 500))
        local full_name = pax_path or (prefix ~= "" and (prefix .. "/" .. name) or name)
        pax_path = nil

        local data = tar_bytes:sub(pos, pos + size - 1)
        pos = pos + ((size + 511) // 512) * 512

        if typeflag == "x" then
            -- PAX extended header (used by `git archive` for long paths or metadata).
            for line in data:gmatch("[^\n]+") do
                local key, val = line:match("^%d+%s+([^=]+)=(.*)$")
                if key == "path" then pax_path = val end
            end
        elseif typeflag == "g" then
            -- Global PAX header (e.g., git archive comment): skip.
        else
            entries[#entries + 1] = {
                name = full_name,
                mode = mode,
                uid = uid,
                gid = gid,
                size = size,
                mtime = mtime,
                typeflag = typeflag,
                is_reg = (typeflag == "0" or typeflag == "\0"),
                uname = uname,
                gname = gname,
                data = data,
            }
        end
    end
    return entries
end

-- Deterministic gzip-9 compression & decompression via system `gzip` ---------

function M.gunzip(gz_bytes, tmp_dir, proc)
    if #gz_bytes < 18 or gz_bytes:byte(1) ~= 0x1f or gz_bytes:byte(2) ~= 0x8b or gz_bytes:byte(3) ~= 8 then
        error("not a gzip stream", 0)
    end
    if proc and proc.capture and tmp_dir then
        local base = tmp_dir .. "/.titan-gunzip-" .. tostring(math.random(100000000, 999999999))
        local in_path = base .. ".gz"
        local ok_w, werr = pcall(M.write_file_checked, in_path, gz_bytes)
        if not ok_w then
            os.remove(in_path)
            error(werr, 0)
        end
        local res = proc.capture({ "gzip", "-dc", in_path }, { stderr_to_stdout = false })
        os.remove(in_path)
        if not res.started or not res.ok then
            error("gzip -dc failed: " .. tostring(res.diagnostic or res.status), 0)
        end
        return res.output or ""
    end
    local flg = gz_bytes:byte(4)
    local pos = 11
    if (flg & 4) ~= 0 then
        local xlen = string.unpack("<I2", gz_bytes, pos)
        pos = pos + 2 + xlen
    end
    if (flg & 8) ~= 0 then
        local z = gz_bytes:find("\0", pos, true)
        pos = assert(z, "truncated gzip filename") + 1
    end
    if (flg & 16) ~= 0 then
        local z = gz_bytes:find("\0", pos, true)
        pos = assert(z, "truncated gzip comment") + 1
    end
    if (flg & 2) ~= 0 then
        pos = pos + 2
    end
    local comp_size = #gz_bytes - 8 - pos + 1
    local out = M.inflate_raw(gz_bytes, pos, comp_size)
    local crc, isize = string.unpack("<I4I4", gz_bytes, #gz_bytes - 7)
    if (#out & MASK32) ~= isize then error("gzip size mismatch", 0) end
    if M.crc32(out) ~= crc then error("gzip CRC32 mismatch", 0) end
    return out
end

-- Compress `raw_bytes` with `gzip -n -9` and normalize the 10-byte RFC 1952 header
-- to `\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xff` (mtime=0, XFL=2 max compression, OS=unknown)
-- so output bytes are identical across Linux, macOS, and Windows MSYS2.
function M.gzip_deterministic(raw_bytes, tmp_dir, proc)
    local base = (tmp_dir or ".") .. "/.titan-gz-" .. tostring(math.random(100000000, 999999999))
    local in_path = base .. ".in"
    local out_path = base .. ".gz"
    local ok_w, werr = pcall(M.write_file_checked, in_path, raw_bytes)
    if not ok_w then
        os.remove(in_path)
        error(werr, 0)
    end

    local gz
    if proc and proc.capture then
        local res = proc.capture({ "gzip", "-n", "-9", "-c", in_path }, { stderr_to_stdout = false })
        os.remove(in_path)
        if not res.started or not res.ok then
            error("gzip -n -9 failed: " .. tostring(res.diagnostic or res.status), 0)
        end
        gz = res.output or ""
    else
        local is_win = package.config:sub(1, 1) == "\\"
        local cmd = is_win
            and string.format('gzip -n -9 -c "%s" > "%s"', in_path, out_path)
            or string.format("gzip -n -9 -c '%s' > '%s'",
                in_path:gsub("'", "'\\''"), out_path:gsub("'", "'\\''"))
        local ok = os.execute(cmd)
        os.remove(in_path)
        if not ok then
            os.remove(out_path)
            error("gzip -n -9 failed", 0)
        end
        local gf, gerr = io.open(out_path, "rb")
        if not gf then
            os.remove(out_path)
            error("cannot read gzip output: " .. tostring(gerr), 0)
        end
        gz = gf:read("a")
        local ok_c = gf:close()
        os.remove(out_path)
        if gz == nil or not ok_c then
            error("failed reading gzip output", 0)
        end
    end
    if #gz < 18 or gz:sub(1, 3) ~= "\31\139\8" then
        error("unexpected gzip output header", 0)
    end
    -- Normalize flags=0, mtime=0, XFL=2, OS=255 (identical to GzipFile mtime=0 compresslevel=9).
    return "\31\139\8\0\0\0\0\0\2\255" .. gz:sub(11)
end

return M
