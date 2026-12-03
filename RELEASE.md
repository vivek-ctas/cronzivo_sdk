# Release

1. `npm run verify`
2. Bump package versions as needed.
3. `npm run pack:all -- <dest-dir>...` to generate/copy tarballs.
4. Consumers install with `file:./vendor/cronzivo-packs/<tarball>` and run `npm install`.
5. Verify consumer `npm ci` and build with vendored tarballs.
