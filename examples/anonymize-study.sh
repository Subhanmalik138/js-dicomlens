# Anonymize a study consistently: same salt => same UID mapping across files
node src/cli.js anonymize slice1.dcm anon1.dcm --salt study-42
node src/cli.js anonymize slice2.dcm anon2.dcm --salt study-42

# CI gate: fail the pipeline on structural errors
node src/cli.js check incoming.dcm --json
