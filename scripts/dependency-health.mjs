import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Build a finding object, consistent with ship-check.mjs. */
export function finding(level, code, message, detail) {
  return { level, code, message, ...(detail === undefined ? {} : { detail }) };
}

/** Run a command synchronously, capturing output. */
export function runCmd(cmd, args, root) {
  const r = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 6 * 60 * 1000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    ok: r.status === 0,
    code: r.status,
    output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
  };
}

/** Detect Java build tool from root files. */
export function detectBuildTool(root) {
  let files = [];
  try { files = fs.readdirSync(root); } catch { return null; }
  const lower = files.map((f) => f.toLowerCase());
  if (lower.includes('pom.xml')) return 'maven';
  if (
    lower.includes('build.gradle') ||
    lower.includes('build.gradle.kts') ||
    lower.includes('settings.gradle') ||
    lower.includes('settings.gradle.kts')
  ) {
    return 'gradle';
  }
  return null;
}

/** Maven wrapper command depending on platform. */
export function mavenCmd() {
  return process.platform === 'win32' ? 'mvn.cmd' : 'mvn';
}

/** Gradle wrapper command depending on platform. */
export function gradleCmd(root) {
  const wrapper = path.join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  return fs.existsSync(wrapper) ? wrapper : (process.platform === 'win32' ? 'gradle.bat' : 'gradle');
}

/**
 * Parse `mvn dependency:tree` text output.
 * Returns array of { groupId, artifactId, version, scope, depth }.
 * Depth 0 is the project itself; depth 1 are direct dependencies.
 */
export function parseDependencyTree(output) {
  const deps = [];
  const lines = output.split('\n');
  for (const line of lines) {
    const m = line.match(/^[^\[]*[\\+|]\s*-+\s+([^:]+):([^:]+):([^:]+):([^:]+):([^\s]+)/);
    if (!m) continue;
    const depth = (line.match(/[|\\]/g) || []).length;
    deps.push({
      groupId: m[1].trim(),
      artifactId: m[2].trim(),
      type: m[3].trim(),
      version: m[4].trim(),
      scope: m[5].trim(),
      depth: Math.max(0, depth - 1),
    });
  }
  return deps;
}

/**
 * Parse `mvn versions:display-dependency-updates` output.
 * Returns array of { groupId, artifactId, current, available }.
 */
export function parseVersionUpdates(output) {
  const updates = [];
  const lines = output.split('\n');
  for (const line of lines) {
    const m = line.match(/([^\s]+):([^\s]+)\s*\.\.\.\s*([^\s]+)\s*->\s*([^\s]+)/);
    if (!m) continue;
    updates.push({
      groupId: m[1].trim(),
      artifactId: m[2].trim(),
      current: m[3].trim(),
      available: m[4].trim(),
    });
  }
  return updates;
}

/**
 * Check dependencies of a Java/Maven/Gradle project and return findings only.
 * No stdout, no exit code. Intended to be composed inside other devcrew checks (e.g. ship).
 */
export function checkDependencies(root = process.cwd()) {
  const safeRoot = path.resolve(root);
  const buildTool = detectBuildTool(safeRoot);
  const findings = [];

  if (!buildTool) {
    findings.push(finding('warn', 'no-build-tool', 'No pom.xml or build.gradle(kts) found; dependency check needs a Maven or Gradle project.'));
    return { findings, buildTool };
  }

  // 1. Dependency tree
  let treeOutput = '';
  let versionsOutput = '';

  if (buildTool === 'maven') {
    const tree = runCmd(mavenCmd(), ['dependency:tree', '-Dincludes=*', '-DoutputType=text'], safeRoot);
    if (!tree.ok) {
      findings.push(finding('fail', 'dependency-tree-failed', `mvn dependency:tree failed (exit ${tree.code}).`, tree.output.slice(0, 2000)));
    } else {
      treeOutput = tree.output;
    }

    const versions = runCmd(mavenCmd(), [
      'org.codehaus.mojo:versions-maven-plugin:display-dependency-updates',
      '-DincludeScope=compile',
    ], safeRoot);
    if (versions.ok) versionsOutput = versions.output;
  } else if (buildTool === 'gradle') {
    const gw = gradleCmd(safeRoot);
    const tree = runCmd(gw, ['dependencies', '--configuration', 'runtimeClasspath'], safeRoot);
    if (!tree.ok) {
      findings.push(finding('fail', 'dependency-tree-failed', `gradle dependencies failed (exit ${tree.code}).`, tree.output.slice(0, 2000)));
    } else {
      treeOutput = tree.output;
    }
  }

  // 2. Parse tree
  const deps = parseDependencyTree(treeOutput);
  const directDeps = deps.filter((d) => d.depth <= 1);
  const transitiveDeps = deps.filter((d) => d.depth > 1);

  if (deps.length > 0) {
    findings.push(
      finding('info', 'dependency-count', `${deps.length} dependencies detected (${directDeps.length} direct, ${transitiveDeps.length} transitive).`),
      finding('info', 'direct-dependencies', directDeps.map((d) => `${d.groupId}:${d.artifactId}:${d.version}`).join('\n') || 'none parsed')
    );
  } else if (treeOutput) {
    findings.push(finding('warn', 'dependency-tree-empty', 'Dependency tree produced no parseable entries.'));
  }

  // 3. Version updates
  const updates = parseVersionUpdates(versionsOutput);
  if (updates.length > 0) {
    for (const u of updates) {
      findings.push(
        finding('warn', 'dependency-outdated', `${u.groupId}:${u.artifactId} ${u.current} → ${u.available} available.`)
      );
    }
  } else if (versionsOutput) {
    findings.push(finding('info', 'dependencies-up-to-date', 'No dependency updates reported by versions plugin.'));
  } else if (buildTool === 'maven') {
    findings.push(finding('info', 'versions-plugin-skipped', 'versions-maven-plugin not available; run `mvn versions:display-dependency-updates` manually to check for updates.'));
  }

  // 4. Lockfile / version catalog hint
  const hasGradleLock = fs.existsSync(path.join(safeRoot, 'gradle.lockfile'));
  const hasVersionCatalog = fs.existsSync(path.join(safeRoot, 'gradle/libs.versions.toml'));
  if (buildTool === 'gradle' && !hasGradleLock && !hasVersionCatalog) {
    findings.push(finding('warn', 'gradle-lockfile-missing', 'No gradle.lockfile or libs.versions.toml found; consider enabling dependency locking or a version catalog.'));
  }

  return { findings, buildTool };
}

/**
 * Run the dependency-health check against a Java project root.
 * Returns a report object compatible with devcrew's text/JSON reporters.
 */
export function runDependencyHealth({ root = process.cwd(), json = false } = {}) {
  const safeRoot = path.resolve(root);
  const { findings, buildTool } = checkDependencies(safeRoot);
  const report = summarize(findings, safeRoot);
  report.buildTool = buildTool;
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatText(report)}\n`);
  return report.ok ? 0 : 1;
}

export function summarize(findings, root) {
  const counts = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const f of findings) counts[f.level] = (counts[f.level] || 0) + 1;
  const verdict = counts.fail > 0 ? 'FAIL' : counts.warn > 0 ? 'PASS WITH WARNINGS' : 'PASS';
  return {
    tool: 'devcrew dependency-health',
    root,
    buildTool,
    verdict,
    counts,
    findings,
    ok: counts.fail === 0,
  };
}

export function formatText(report) {
  const lines = [`devcrew dependency-health — ${report.root}`, `Build tool: ${report.buildTool}`, ''];
  for (const f of report.findings) {
    lines.push(`[${f.level.toUpperCase()}] ${f.code}: ${f.message}`);
    if (f.detail) lines.push(`         ${f.detail.split('\n').filter(Boolean).slice(-4).join('\n         ')}`);
  }
  lines.push('', `RESULT: ${report.verdict} (${report.counts.pass || 0} pass, ${report.counts.warn || 0} warn, ${report.counts.fail || 0} fail, ${report.counts.info || 0} info)`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = { root: process.cwd(), json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') opts.json = true;
    else if (argv[i] === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (argv[i] === '--help') {
      process.stdout.write('Usage: node dependency-health.mjs [--root <path>] [--json]\n');
      process.exit(0);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.url)) {
  process.exitCode = runDependencyHealth(parseArgs(process.argv.slice(2)));
}
