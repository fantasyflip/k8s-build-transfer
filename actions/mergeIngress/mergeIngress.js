const fs = require("fs");
const path = require("path");
const { objectsEqual } = require("../../utils");
const { getInput } = require("@actions/core");

const namespace = getInput("namespace");
const deploymentPath = getInput("deployment-path");

const targetPath = path.join("infra", "namespace", namespace, "ingress.json");
const sourcePath = path.join("source", deploymentPath, "ingress.json");

const targetContent = JSON.parse(fs.readFileSync(targetPath));
const targetRules = targetContent.spec.rules;
const currentRules = JSON.parse(fs.readFileSync(sourcePath)).spec.rules;

// Every rule of the source ingress is merged, not only the first one, so an
// app can serve several hosts.
const newHosts = [];

for (const rule of currentRules) {
  if (targetRules.some((target) => objectsEqual(target, rule))) {
    console.log(`Rule for ${rule.host} already exists in target ingress ruleset`);
    continue;
  }

  // A host that is already routed differently stops the workflow.
  if (targetRules.some((target) => target.host === rule.host)) {
    console.error(`Error: Host ${rule.host} already exists in target ingress`);
    process.exit(1);
  }

  console.log(`Add rule for ${rule.host} to target ingress ruleset`);
  targetRules.push(rule);
  newHosts.push(rule.host);
}

if (newHosts.length === 0) {
  console.log("All rules already exist in target ingress ruleset");
  process.exit(0);
}

// k8s-receive-apply reads a single [H=...] tag, so only the first new host
// gets its DNS record created automatically.
console.log(`New host detected. DNS record necessary for ${newHosts[0]}.`);
fs.appendFileSync(process.env.GITHUB_ENV, `RT_NEW_HOST=${newHosts[0]}\n`);
for (const host of newHosts.slice(1)) {
  console.log(
    `::warning::New host ${host} needs a DNS record; only ${newHosts[0]} is set automatically`
  );
}

console.log("Write updated content to target file");
targetContent.spec.rules = targetRules;
fs.writeFileSync(targetPath, JSON.stringify(targetContent, null, 2));
