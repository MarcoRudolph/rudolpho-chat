// Deploys the OpenNext build with wrangler. Used by `npm run cf:deploy`, which
// is also what the Cloudflare Workers Builds "Deploy command" should call.
//
// Wrangler renamed `--experimental-autoconfig` to `--autoconfig` (4.71 only has
// the former, 4.162 only the latter, and an unknown flag aborts the deploy), so
// the flag is picked from the installed version instead of being hard-coded.
// Extra arguments are passed through, e.g. `npm run cf:deploy -- --dry-run`.
const { execSync, spawnSync } = require("node:child_process");

const help = execSync("npx wrangler deploy --help", { encoding: "utf8" });
const flag = ["--autoconfig", "--experimental-autoconfig"].find((name) =>
  new RegExp(`(^|\\s)${name}(\\s|,)`, "m").test(help)
);

// Autoconfig stays off so wrangler deploys exactly what wrangler.toml describes
// (see scripts/guard-cloudflare-config.js for the config-redirect check).
const args = ["wrangler", "deploy", ...(flag ? [`${flag}=false`] : []), ...process.argv.slice(2)];
console.log(`[cf:deploy] npx ${args.join(" ")}`);

const result = spawnSync("npx", args, { stdio: "inherit", shell: true });
process.exit(result.status ?? 1);
