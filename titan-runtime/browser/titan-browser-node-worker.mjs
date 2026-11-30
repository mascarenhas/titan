import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classify, execute, knownTrap, observeImage, reason, relativePath } from "./titan-browser-page.mjs";

const control = message => process.send?.(message);
const failure = (error, terminal = false) =>
    control({ type: "failure", category: classify(error), reason: reason(error), knownTrap: knownTrap(error), terminal });
process.on("uncaughtException", error => failure(error));
process.on("unhandledRejection", error => control({ type: "failure", category: "unhandled", reason: reason(error) }));

// IPC keeps the worker alive even if an unfinished image has no live JS handles.
process.on("message", message => {
    if (message?.type === "shutdown") {
        process.stdout.write("", () => process.stderr.write("", () => process.exit(0)));
    } else if (message?.type === "start") {
        run(message.config).catch(error => failure(error, true));
    } else {
        control({ type: "failure", category: "harness", reason: "invalid supervisor command" });
    }
});

async function run(config) {
    const root = await realpath(config.root);
    async function asset(path) {
        const file = await realpath(resolve(root, ...relativePath(path).split("/")));
        const rel = relative(root, file);
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("asset path escapes --root");
        return file;
    }
    const images = new Map();
    const wrappers = new WeakMap();
    const host = {
        stdout: chunk => { process.stdout.write(Buffer.from(chunk)); },
        stderr: chunk => { process.stderr.write(Buffer.from(chunk)); },
        control,
        module: async path => import(pathToFileURL(await asset(path)).href),
        async processes(path) {
            const manifestFile = await asset(path);
            const baseDir = dirname(manifestFile);
            const mod = await import(pathToFileURL(manifestFile).href);
            const raw = mod.default;
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
                throw new Error("--processes module must default-export a plain object");
            }
            const resolveEntry = async specifier => {
                if (specifier instanceof URL) specifier = specifier.href;
                if (typeof specifier !== "string" || !specifier || specifier.includes("\0")) return specifier;
                const targetPath = specifier.startsWith("file:") ? fileURLToPath(specifier) : resolve(baseDir, specifier);
                const target = await realpath(targetPath);
                const rel = relative(root, target);
                if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
                    throw new Error("process path escapes --root");
                }
                return pathToFileURL(target).href;
            };
            const out = Object.create(null);
            for (const [name, entry] of Object.entries(raw)) {
                if (typeof entry === "string" || entry instanceof URL) {
                    out[name] = await resolveEntry(entry);
                } else if (entry !== null && typeof entry === "object" && entry.module !== undefined) {
                    out[name] = { ...entry, module: await resolveEntry(entry.module) };
                } else {
                    out[name] = entry;
                }
            }
            return out;
        },
        image(path) {
            if (!images.has(path)) images.set(path, (async () => {
                const file = await asset(path);
                const module = await import(pathToFileURL(file).href);
                if (typeof module.default !== "function") throw new Error("image must export a default create function");
                if (!wrappers.has(module.default)) wrappers.set(module.default,
                    observeImage(module.default, control, config.allowDegradedTrace));
                return Object.freeze({
                    create: wrappers.get(module.default),
                    locateFile: name => resolve(dirname(file), name),
                });
            })());
            return images.get(path);
        },
        bytes: async path => new Uint8Array(await readFile(await asset(path))),
        async gc() {
            if (typeof globalThis.gc !== "function") throw new Error("Node garbage collection is unavailable");
            globalThis.gc();
        },
    };
    await execute(config, host);
}
