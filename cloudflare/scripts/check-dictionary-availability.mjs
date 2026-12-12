import { checkDictionary, dictionaryChecks } from '../src/availability.mjs';

for (const check of dictionaryChecks) {
  try {
    await checkDictionary(check, process.argv[2]);
    console.log(`OK ${check.path} (${check.language})`);
  } catch (error) {
    console.error(`FAILED ${check.path} (${check.language}): ${error.message}`);
    process.exitCode = 1;
  }
}
