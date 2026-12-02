#!/usr/bin/env bash
set -euo pipefail

# This script is the authority for the wasm-bindgen CLI release identity and its
# pinned SHA-256 digests; keep the version aligned with Cargo.lock's wasm-bindgen.
version=0.2.130
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    target=x86_64-unknown-linux-musl
    digest=9687f3bb551b9f66f37ed32a40d7913a00f7962db653054e56857bc306c3227f
    ;;
  Linux-aarch64)
    target=aarch64-unknown-linux-musl
    digest=99ffc93ce80081b91632e2b539b782821a8f3439ab0fddc645287462b2f55d3d
    ;;
  *)
    echo "Unsupported wasm-bindgen CI host: $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

working_dir="$(mktemp -d)"
trap 'rm -rf "$working_dir"' EXIT
archive="$working_dir/wasm-bindgen.tar.gz"
url="https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${version}/wasm-bindgen-${version}-${target}.tar.gz"
curl --fail --location --silent --show-error --retry 3 "$url" --output "$archive"
printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status || {
  echo "wasm-bindgen release checksum did not match the pinned digest" >&2
  exit 1
}
tar -xzf "$archive" -C "$working_dir"
install_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/maps-wasm-bindgen-ci/bin"
mkdir -p "$install_dir"
install -m 0755 "$working_dir/wasm-bindgen-${version}-${target}/wasm-bindgen" "$install_dir/wasm-bindgen"
"$install_dir/wasm-bindgen" --version
export PATH="$install_dir:$PATH"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "$install_dir" >> "$GITHUB_PATH"
else
  printf 'Add %s to PATH to use wasm-bindgen in subsequent commands.\n' "$install_dir"
fi
