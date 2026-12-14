# Quarantined end-to-end tests

Tests that are known to fail and are skipped until fixed. This file is the only list: each entry
names the test, the reason, the date, and the issue or PR that will fix it if there is one. A quarantined test is skipped in
its spec with `test.fixme(...)` and a comment pointing here.

Do not add a test here to get a PR green. Quarantine is for failures that are understood and not
caused by the change under review, and the maintainer agrees to each entry.

| Test | Projects | Reason | Since |
|---|---|---|---|
