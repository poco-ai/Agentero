/**
 * Stage the platform PDFium shared library into src-tauri/pdfium/ so Tauri can
 * bundle it (macOS `bundle.macOS.frameworks`, Windows/Linux `bundle.resources`).
 *
 * liteparse dlopens PDFium at runtime. Its build script bakes an absolute path
 * into the binary that only exists on the build machine, so a packaged app on a
 * user machine finds nothing and panics.
 *
 * PDFIUM_RELEASE_TAG must match liteparse-pdfium-sys's build.rs — bump it when
 * upgrading the `liteparse` dependency in crates/agentero-core/Cargo.toml.
 *
 * Usage:
 *   node scripts/prepare-pdfium.mjs
 *   node scripts/prepare-pdfium.mjs --extract <dir>
 *
 * `--extract` unpacks the full archive (library + headers) into <dir> without
 * touching src-tauri/pdfium; CI uses it to provision the build-script cache and
 * runtime search paths from one tag definition.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const PDFIUM_RELEASE_TAG = "chromium/8193";
const PDFIUM_RELEASE_URL =
	"https://github.com/run-llama/pdfium-binaries/releases/download";
const PDFIUM_RELEASE_API =
	"https://api.github.com/repos/run-llama/pdfium-binaries/releases";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "src-tauri", "pdfium");

fs.mkdirSync(outDir, { recursive: true });

function hostTriple() {
	try {
		return execFileSync("rustc", ["--print", "host-tuple"], {
			encoding: "utf8",
		}).trim();
	} catch {
		const out = execFileSync("rustc", ["-Vv"], { encoding: "utf8" });
		const line = out.split("\n").find((l) => l.startsWith("host:"));
		if (!line) throw new Error("could not determine host triple");
		return line.split(/\s+/)[1];
	}
}

const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple();
const tauriPlatform = process.env.TAURI_ENV_PLATFORM || "";

// Mobile parses PDFs on the paired desktop Host; src-tauri/Cargo.toml gates
// liteparse out of iOS/Android builds entirely.
if (
	tauriPlatform === "android" ||
	tauriPlatform === "ios" ||
	/-android|-ios\b/.test(triple)
) {
	console.log(
		`[prepare-pdfium] mobile (${tauriPlatform || triple}): nothing to stage`,
	);
	process.exit(0);
}

/** Mirrors `pdfium_asset_stem` in liteparse-pdfium-sys/build.rs. */
const ASSETS = {
	"aarch64-apple-darwin": "pdfium-mac-arm64",
	"x86_64-apple-darwin": "pdfium-mac-x64",
	"x86_64-unknown-linux-gnu": "pdfium-linux-x64",
	"x86_64-unknown-linux-musl": "pdfium-linux-musl-x64",
	"aarch64-unknown-linux-gnu": "pdfium-linux-arm64",
	"aarch64-unknown-linux-musl": "pdfium-linux-arm64",
	"armv7-unknown-linux-gnueabihf": "pdfium-linux-arm",
	"x86_64-pc-windows-msvc": "pdfium-win-x64",
	"x86_64-pc-windows-gnu": "pdfium-win-x64",
	"aarch64-pc-windows-msvc": "pdfium-win-arm64",
	"i686-pc-windows-msvc": "pdfium-win-x86",
	"i686-pc-windows-gnu": "pdfium-win-x86",
};

// Keep these archive digests in sync with PDFIUM_SHA256 in liteparse-pdfium-sys.
const PDFIUM_SHA256 = {
	"pdfium-linux-arm":
		"8783c82198d997f6b8205afffec3cb053460cbec30a64861f7e3deededdbf378",
	"pdfium-linux-arm64":
		"fd2706a65384f997619e02f11c2689bc5624ca66803e019b400d540b7e7d4f75",
	"pdfium-linux-musl-x64":
		"09b7daa839e403b4c4fbc430b97428982b5ac5a6caa7eaf46bf04b97309a30da",
	"pdfium-linux-x64":
		"710f32f225a40161fe08d0abadb900661a85a7995ce618d7e56825ec6521df75",
	"pdfium-mac-arm64":
		"aa30b19e440283100ca716ed3f9cd920a2069e52de0dfbcfc614ab3f21df6ff8",
	"pdfium-mac-x64":
		"ad35a5b886f72134bbdb817f17ff7c76df50faf191d8f75688ece68f22506975",
	"pdfium-win-arm64":
		"8da78ef32520c3aab385ad4421f87fd9f09b4667d20e3316e907fa9441187ee1",
	"pdfium-win-x64":
		"65806cf686e162a01703d7f4da9ae0ff9a2070f076b3e2620de15ecad838f950",
	"pdfium-win-x86":
		"237353a419cd154274c85d73ae01cf6a5ea7ece5d22e2900e97aabb65b4dc916",
};

const asset = ASSETS[triple];
if (!asset) {
	console.error(`[prepare-pdfium] unsupported target: ${triple}`);
	process.exit(1);
}

const isWin = triple.includes("windows");
const isMac = triple.includes("apple-darwin");
const libName = isWin
	? "pdfium.dll"
	: isMac
		? "libpdfium.dylib"
		: "libpdfium.so";
const dest = path.join(outDir, libName);

/** Mirrors `dirs_cache` in liteparse-pdfium-sys/build.rs. */
function cacheRoot() {
	if (process.env.XDG_CACHE_HOME) return process.env.XDG_CACHE_HOME;
	if (isWin) {
		return (
			process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
		);
	}
	return isMac
		? path.join(os.homedir(), "Library", "Caches")
		: path.join(os.homedir(), ".cache");
}

const cacheDir = path.join(
	cacheRoot(),
	"pdfium-rs",
	PDFIUM_RELEASE_TAG.replace("/", "_"),
	asset,
);
// pdfium-binaries puts the Windows DLL in bin/, the Unix shared library in lib/.
const cacheLibDir = path.join(cacheDir, isWin ? "bin" : "lib");

function candidateDirs() {
	const dirs = [];
	if (process.env.PDFIUM_LIB_PATH) dirs.push(process.env.PDFIUM_LIB_PATH);
	dirs.push(cacheLibDir);
	return dirs;
}

function findStaged() {
	for (const dir of candidateDirs()) {
		const candidate = path.join(dir, libName);
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

function githubToken() {
	return process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
}

function authHeaders() {
	const token = githubToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * GitHub's release download endpoint intermittently answers 500/504 while the
 * REST API stays healthy, so retry transient failures instead of failing CI on
 * a single hiccup.
 */
async function fetchWithRetry(url, options = {}, attempts = 3) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		let response;
		try {
			response = await fetch(url, options);
		} catch (error) {
			lastError = error;
		}
		if (response) {
			if (response.ok) return response;
			lastError = new Error(`GET ${url}: HTTP ${response.status}`);
			const transient = response.status >= 500 || response.status === 429;
			await response.body?.cancel?.();
			if (!transient) throw lastError;
		}
		if (attempt < attempts) await sleep(1000 * 2 ** (attempt - 1));
	}
	throw lastError;
}

async function extractArchive(response) {
	const contents = Buffer.from(await response.arrayBuffer());
	if (
		createHash("sha256").update(contents).digest("hex") !== PDFIUM_SHA256[asset]
	) {
		throw new Error(
			`Invalid checksum for ${asset}.tgz (${PDFIUM_RELEASE_TAG})`,
		);
	}
	const tmp = `${cacheDir}.tmp`;
	fs.rmSync(tmp, { recursive: true, force: true });
	fs.mkdirSync(tmp, { recursive: true });
	const archive = path.join(tmp, "pdfium.tgz");
	fs.writeFileSync(archive, contents);
	execFileSync("tar", ["-xzf", archive, "-C", tmp], { stdio: "inherit" });
	fs.rmSync(archive, { force: true });
	fs.rmSync(cacheDir, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
	fs.renameSync(tmp, cacheDir);
	console.log(`[prepare-pdfium] cached at ${cacheDir}`);
}

/** Resolve the same archive through the release asset API, which redirects to a
 * different download service than the `releases/download` URL. */
async function assetApiUrl() {
	const tag = encodeURIComponent(PDFIUM_RELEASE_TAG);
	const response = await fetchWithRetry(
		`${PDFIUM_RELEASE_API}/tags/${tag}`,
		{ headers: authHeaders() },
		2,
	);
	const release = await response.json();
	const match = release.assets?.find((entry) => entry.name === `${asset}.tgz`);
	if (!match) {
		throw new Error(`${PDFIUM_RELEASE_TAG} has no ${asset}.tgz asset`);
	}
	return match.url;
}

async function download() {
	const directUrl = `${PDFIUM_RELEASE_URL}/${PDFIUM_RELEASE_TAG.replace("/", "%2F")}/${asset}.tgz`;
	console.log(`[prepare-pdfium] GET ${directUrl}`);
	try {
		await extractArchive(await fetchWithRetry(directUrl));
		return;
	} catch (error) {
		console.warn(
			`[prepare-pdfium] release download failed (${error.message}); retrying via the asset API`,
		);
	}
	const url = await assetApiUrl();
	console.log(`[prepare-pdfium] GET ${url}`);
	await extractArchive(
		await fetchWithRetry(url, {
			headers: { Accept: "application/octet-stream", ...authHeaders() },
		}),
	);
}

const extractIndex = process.argv.indexOf("--extract");
if (extractIndex !== -1) {
	const dest = process.argv[extractIndex + 1];
	if (!dest) {
		console.error("[prepare-pdfium] --extract needs a destination directory");
		process.exit(1);
	}
	if (
		!fs.existsSync(path.join(cacheDir, "include")) ||
		!fs.existsSync(path.join(cacheLibDir, libName))
	) {
		await download();
	}
	const extractedLib = path.join(cacheLibDir, libName);
	if (!fs.existsSync(extractedLib)) {
		console.error(`[prepare-pdfium] ${extractedLib} missing after download`);
		process.exit(1);
	}
	fs.rmSync(dest, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.cpSync(cacheDir, dest, { recursive: true });
	console.log(`[prepare-pdfium] extracted ${asset} to ${dest}`);
	process.exit(0);
}

let src = findStaged();
if (!src) {
	await download();
	src = findStaged();
}
if (!src) {
	console.error(`[prepare-pdfium] ${libName} not found after download`);
	process.exit(1);
}

// A truncated dylib would ship a broken installer, so refuse implausible sizes.
const size = fs.statSync(src).size;
if (size < 1024 * 1024) {
	console.error(`[prepare-pdfium] ${src} is only ${size} bytes; refusing`);
	process.exit(1);
}

// Different PDFium releases can have the same byte length. Compare the
// prepared library so the macOS install-name rewrite does not cause churn.
const stageDir = fs.mkdtempSync(path.join(outDir, ".stage-"));
const staged = path.join(stageDir, libName);
try {
	fs.copyFileSync(src, staged);
	fs.chmodSync(staged, 0o644);
	if (isMac) {
		execFileSync("install_name_tool", [
			"-id",
			"@rpath/libpdfium.dylib",
			staged,
		]);
	}
	if (
		!fs.existsSync(dest) ||
		!fs.readFileSync(staged).equals(fs.readFileSync(dest))
	) {
		fs.renameSync(staged, dest);
	}
} finally {
	fs.rmSync(stageDir, { recursive: true, force: true });
}

console.log(`[prepare-pdfium] ${src} → ${dest} (${size} bytes)`);
