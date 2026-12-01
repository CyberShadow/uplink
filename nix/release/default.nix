# A binary release's archive: the static executable, with the license and
# an example configuration, and its checksum.
{ pkgs, static, version }:
pkgs.runCommand "uplink-release-${version}" {
  inherit version;
  nativeBuildInputs = [ pkgs.xz ];
} ''
  mkdir -p "$out" stage/uplink
  install -m755 ${static}/bin/uplink stage/uplink/uplink
  cp ${../../LICENSE} stage/uplink/LICENSE
  cp ${../../examples/uplink.yaml} stage/uplink/uplink.example.yaml

  reported=$(stage/uplink/uplink --version)
  if [ "$reported" != "uplink ${version}" ]; then
    echo "uplink --version says: $reported, not uplink ${version}" >&2
    exit 1
  fi

  archive=uplink-linux-${pkgs.stdenv.hostPlatform.parsed.cpu.name}.tar.xz
  tar --sort=name --mtime=@1 --owner=0 --group=0 --numeric-owner \
    -cf - -C stage uplink | xz -9e -T1 > "$out/$archive"
  (cd "$out" && sha256sum "$archive" > "$archive.sha256")
''
