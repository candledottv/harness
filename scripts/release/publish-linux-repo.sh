#!/usr/bin/env bash
# Builds and publishes the shared static APT (.deb), RPM (.rpm), and Arch Linux pacman (.pkg.tar.zst)
# repositories for https://pkg.candle.tv on S3-compatible object storage.
#
# Usage:
#   scripts/release/publish-linux-repo.sh <version> <dist dir> [--stage-only <output dir>]
#
# Guarded cleanly when PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is unset (exits 0 with a notice), so
# releases never fail before bucket and GPG secrets are provisioned. When --stage-only <output dir> is
# passed, stages packages, setup scripts, and unsigned Arch pacman repo DBs locally without touching
# remote storage or GPG (preserving any pre-existing sibling packages in the target directory).
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: publish-linux-repo.sh <version> <dist dir> [--stage-only <output dir>]" >&2
  exit 2
fi

version="$1"
dist="$2"
shift 2

stage_only=0
stage_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --stage-only)
      [ "$#" -ge 2 ] || { echo "publish-linux-repo.sh: --stage-only requires an output dir" >&2; exit 2; }
      stage_only=1
      stage_dir="$2"
      shift 2
      ;;
    *)
      echo "publish-linux-repo.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || { echo "publish-linux-repo.sh: version must be X.Y.Z, got '${version}'" >&2; exit 1; }
[ -d "$dist" ] || { echo "publish-linux-repo.sh: dist dir not found: ${dist}" >&2; exit 1; }

if [ "$stage_only" -eq 0 ]; then
  if [ -z "${PKG_R2_BUCKET:-}" ] || [ -z "${PKG_GPG_PRIVATE_KEY:-}" ]; then
    echo "publish-linux-repo.sh: PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is not set; skipping static APT/RPM/Arch repo publish"
    exit 0
  fi
  if [ -z "${PKG_R2_ENDPOINT:-}" ]; then
    echo "publish-linux-repo.sh: PKG_R2_ENDPOINT is required when PKG_R2_BUCKET is set" >&2
    exit 1
  fi
fi

deb_amd64="${dist}/candle-harness_${version}_amd64.deb"
deb_arm64="${dist}/candle-harness_${version}_arm64.deb"
rpm_x64="${dist}/candle-harness-${version}-1.x86_64.rpm"
rpm_arm64="${dist}/candle-harness-${version}-1.aarch64.rpm"
arch_x64="${dist}/candle-harness-${version}-1-x86_64.pkg.tar.zst"
arch_arm64="${dist}/candle-harness-${version}-1-aarch64.pkg.tar.zst"

for pkg in "$deb_amd64" "$deb_arm64" "$rpm_x64" "$rpm_arm64" "$arch_x64" "$arch_arm64"; do
  [ -f "$pkg" ] || { echo "publish-linux-repo.sh: missing package ${pkg}" >&2; exit 1; }
done

pkg_base_url="${PKG_BASE_URL:-https://pkg.candle.tv}"

work="$(mktemp -d)"
gnupg_home=""
cleanup() {
  rm -rf "$work"
  if [ -n "$gnupg_home" ]; then rm -rf "$gnupg_home"; fi
}
trap cleanup EXIT

if [ "$stage_only" -eq 1 ]; then
  repo_root="$stage_dir"
  mkdir -p "$repo_root"
else
  repo_root="${work}/repo"
  mkdir -p "$repo_root"
fi

mkdir -p \
  "${repo_root}/apt/pool/main/c/candle-harness" \
  "${repo_root}/apt/dists/stable/main/binary-amd64" \
  "${repo_root}/apt/dists/stable/main/binary-arm64" \
  "${repo_root}/rpm/x86_64" \
  "${repo_root}/rpm/aarch64" \
  "${repo_root}/arch/x86_64" \
  "${repo_root}/arch/aarch64"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

is_gnu_tar=0
if tar --version 2>/dev/null | grep -q "GNU tar"; then
  is_gnu_tar=1
fi

format_desc_entry() {
  local field="$1"
  shift
  [ "$#" -gt 0 ] || return 0
  if [ "$#" -eq 1 ] && [ -z "$1" ]; then
    return 0
  fi
  printf '%%%s%%\n' "$field"
  printf '%s\n' "$@"
  printf '\n'
}

# Builds deterministic pacman repo DBs (candle.db.tar.gz, candle.db, candle.files.tar.gz,
# candle.files) for all *.pkg.tar.zst packages in <arch_dir>, selecting the highest version
# per pkgname so sibling packages (candle, candle-harness, candle-desktop) are all preserved.
build_arch_repo_db() {
  local arch_dir="$1"
  local arch_work
  arch_work="$(mktemp -d "${work}/arch-db-XXXXXX")"
  local db_stage="${arch_work}/db"
  local files_stage="${arch_work}/files"
  mkdir -p "$db_stage" "$files_stage"

  local candidates="${arch_work}/candidates.tsv"
  : > "$candidates"

  local pkgfile
  for pkgfile in "${arch_dir}"/*.pkg.tar.zst; do
    [ -f "$pkgfile" ] || continue
    local pkginfo
    pkginfo="$(tar --zstd -xOf "$pkgfile" .PKGINFO)"
    local p_name="" p_ver="" line key val
    while IFS= read -r line || [ -n "$line" ]; do
      [ -z "$line" ] && continue
      case "$line" in \#*) continue ;; esac
      key="${line%%=*}"
      val="${line#*=}"
      key="${key#"${key%%[![:space:]]*}"}"
      key="${key%"${key##*[![:space:]]}"}"
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      case "$key" in
        pkgname) p_name="$val" ;;
        pkgver) p_ver="$val" ;;
      esac
    done <<< "$pkginfo"
    if [ -z "$p_name" ] || [ -z "$p_ver" ]; then
      echo "publish-linux-repo.sh: invalid .PKGINFO in ${pkgfile}" >&2
      return 1
    fi
    printf '%s\t%s\t%s\n' "$p_name" "$p_ver" "$pkgfile" >> "$candidates"
  done

  if [ ! -s "$candidates" ]; then
    return 0
  fi

  local selected="${arch_work}/selected.tsv"
  LC_ALL=C sort -t $'\t' -k1,1 -k2,2V "$candidates" \
    | awk -F '\t' '{ last[$1] = $0 } END { for (k in last) print last[k] }' \
    | LC_ALL=C sort -t $'\t' -k1,1 > "$selected"

  local -a entries=()
  local sel_name sel_ver sel_file
  while IFS=$'\t' read -r sel_name sel_ver sel_file; do
    [ -n "$sel_name" ] || continue
    local pkginfo
    pkginfo="$(tar --zstd -xOf "$sel_file" .PKGINFO)"

    local pkgname="" pkgbase="" pkgver="" pkgdesc="" url="" builddate="" packager="" isize="" pkgarch=""
    local -a groups=() licenses=() replaces=() conflicts=() provides=() depends=() optdepends=() makedepends=() checkdepends=()
    local line key val
    while IFS= read -r line || [ -n "$line" ]; do
      [ -z "$line" ] && continue
      case "$line" in \#*) continue ;; esac
      key="${line%%=*}"
      val="${line#*=}"
      key="${key#"${key%%[![:space:]]*}"}"
      key="${key%"${key##*[![:space:]]}"}"
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      case "$key" in
        pkgname) pkgname="$val" ;;
        pkgbase) pkgbase="$val" ;;
        pkgver) pkgver="$val" ;;
        pkgdesc) pkgdesc="$val" ;;
        url) url="$val" ;;
        builddate) builddate="$val" ;;
        packager) packager="$val" ;;
        size) isize="$val" ;;
        arch) pkgarch="$val" ;;
        group) groups+=("$val") ;;
        license) licenses+=("$val") ;;
        replaces) replaces+=("$val") ;;
        conflict) conflicts+=("$val") ;;
        provides) provides+=("$val") ;;
        depend) depends+=("$val") ;;
        optdepend) optdepends+=("$val") ;;
        makedepend) makedepends+=("$val") ;;
        checkdepend) checkdepends+=("$val") ;;
      esac
    done <<< "$pkginfo"
    [ -n "$pkgbase" ] || pkgbase="$pkgname"

    local csize sha256 pgpsig=""
    csize="$(wc -c < "$sel_file" | tr -d '[:space:]')"
    sha256="$(sha256_file "$sel_file")"
    if [ -f "${sel_file}.sig" ]; then
      if grep -q 'BEGIN PGP SIGNATURE' "${sel_file}.sig" 2>/dev/null; then
        echo "publish-linux-repo.sh: package signature must be binary (unarmored): ${sel_file}.sig" >&2
        return 1
      fi
      pgpsig="$(base64 < "${sel_file}.sig" | tr -d '\n\r')"
    fi

    local entry_dir="${pkgname}-${pkgver}"
    entries+=("$entry_dir")
    mkdir -p "${db_stage}/${entry_dir}"
    {
      format_desc_entry "FILENAME" "${sel_file##*/}"
      format_desc_entry "NAME" "$pkgname"
      format_desc_entry "BASE" "$pkgbase"
      format_desc_entry "VERSION" "$pkgver"
      format_desc_entry "DESC" "$pkgdesc"
      format_desc_entry "GROUPS" ${groups[@]+"${groups[@]}"}
      format_desc_entry "CSIZE" "$csize"
      format_desc_entry "ISIZE" "$isize"
      format_desc_entry "SHA256SUM" "$sha256"
      format_desc_entry "PGPSIG" "$pgpsig"
      format_desc_entry "URL" "$url"
      format_desc_entry "LICENSE" ${licenses[@]+"${licenses[@]}"}
      format_desc_entry "ARCH" "$pkgarch"
      format_desc_entry "BUILDDATE" "$builddate"
      format_desc_entry "PACKAGER" "$packager"
      format_desc_entry "REPLACES" ${replaces[@]+"${replaces[@]}"}
      format_desc_entry "CONFLICTS" ${conflicts[@]+"${conflicts[@]}"}
      format_desc_entry "PROVIDES" ${provides[@]+"${provides[@]}"}
      format_desc_entry "DEPENDS" ${depends[@]+"${depends[@]}"}
      format_desc_entry "OPTDEPENDS" ${optdepends[@]+"${optdepends[@]}"}
      format_desc_entry "MAKEDEPENDS" ${makedepends[@]+"${makedepends[@]}"}
      format_desc_entry "CHECKDEPENDS" ${checkdepends[@]+"${checkdepends[@]}"}
    } > "${db_stage}/${entry_dir}/desc"

    mkdir -p "${files_stage}/${entry_dir}"
    cp "${db_stage}/${entry_dir}/desc" "${files_stage}/${entry_dir}/desc"
    {
      printf '%%FILES%%\n'
      tar --zstd -tf "$sel_file" | sed 's|^\./||' | grep -Ev '^(\.|$)' | LC_ALL=C sort -u
    } > "${files_stage}/${entry_dir}/files"
  done < "$selected"

  if [ "$is_gnu_tar" -eq 1 ]; then
    tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$db_stage" -cf - -- "${entries[@]}" \
      | gzip -n -9 -c > "${arch_dir}/candle.db.tar.gz"
    tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$files_stage" -cf - -- "${entries[@]}" \
      | gzip -n -9 -c > "${arch_dir}/candle.files.tar.gz"
  else
    tar -C "$db_stage" -cf - -- "${entries[@]}" | gzip -n -9 -c > "${arch_dir}/candle.db.tar.gz"
    tar -C "$files_stage" -cf - -- "${entries[@]}" | gzip -n -9 -c > "${arch_dir}/candle.files.tar.gz"
  fi
  cp "${arch_dir}/candle.db.tar.gz" "${arch_dir}/candle.db"
  cp "${arch_dir}/candle.files.tar.gz" "${arch_dir}/candle.files"
}

if [ "$stage_only" -eq 0 ]; then
  for tool in aws dpkg-scanpackages apt-ftparchive createrepo_c rpmsign gpg gzip tar zstd base64; do
    command -v "$tool" >/dev/null 2>&1 || { echo "publish-linux-repo.sh: ${tool} is required" >&2; exit 1; }
  done
  export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
  export AWS_EC2_METADATA_DISABLED="true"
  # Sync ALL previously published packages (candle, candle-harness, candle-desktop, older versions)
  # BEFORE adding candle-harness so regenerating combined repo metadata never wipes sibling products.
  aws s3 sync "s3://${PKG_R2_BUCKET}/apt/pool/" "${repo_root}/apt/pool/" --endpoint-url "$PKG_R2_ENDPOINT"
  aws s3 sync "s3://${PKG_R2_BUCKET}/rpm/" "${repo_root}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT" --exclude "*/repodata/*"
  aws s3 sync "s3://${PKG_R2_BUCKET}/arch/" "${repo_root}/arch/" --endpoint-url "$PKG_R2_ENDPOINT" \
    --exclude "*/candle.db*" --exclude "*/candle.files*"
fi

cp "$deb_amd64" "${repo_root}/apt/pool/main/c/candle-harness/"
cp "$deb_arm64" "${repo_root}/apt/pool/main/c/candle-harness/"
cp "$rpm_x64" "${repo_root}/rpm/x86_64/"
cp "$rpm_arm64" "${repo_root}/rpm/aarch64/"
cp "$arch_x64" "${repo_root}/arch/x86_64/"
cp "$arch_arm64" "${repo_root}/arch/aarch64/"

cat > "${repo_root}/apt/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle APT repository (${pkg_base_url}/apt).
set -euo pipefail
install -d -m 0755 /usr/share/keyrings
curl -fsSL "${pkg_base_url}/apt/candle-archive-keyring.gpg" -o /usr/share/keyrings/candle-archive-keyring.gpg
chmod 0644 /usr/share/keyrings/candle-archive-keyring.gpg
arch="\$(dpkg --print-architecture)"
cat > /etc/apt/sources.list.d/candle.list <<LIST
deb [arch=\${arch} signed-by=/usr/share/keyrings/candle-archive-keyring.gpg] ${pkg_base_url}/apt stable main
LIST
apt-get update
EOF
chmod 0755 "${repo_root}/apt/setup.sh"

cat > "${repo_root}/rpm/candle.repo" <<EOF
[candle]
name=Candle Repository
baseurl=${pkg_base_url}/rpm/\$basearch
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=${pkg_base_url}/rpm/RPM-GPG-KEY-candle
EOF

cat > "${repo_root}/rpm/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle RPM repository (${pkg_base_url}/rpm).
set -euo pipefail
curl -fsSL "${pkg_base_url}/rpm/candle.repo" -o /etc/yum.repos.d/candle.repo
chmod 0644 /etc/yum.repos.d/candle.repo
EOF
chmod 0755 "${repo_root}/rpm/setup.sh"

cat > "${repo_root}/arch/setup.sh" <<EOF
#!/usr/bin/env bash
# Configures the official Candle Arch Linux pacman repository (${pkg_base_url}/arch).
set -euo pipefail
key_tmp="\$(mktemp)"
trap 'rm -f "\$key_tmp"' EXIT
curl -fsSL "${pkg_base_url}/arch/candle-repo.asc" -o "\$key_tmp"
fpr="\$(gpg --show-keys --with-colons "\$key_tmp" | awk -F: '\$1 == "fpr" {print \$10; exit}')"
[ -n "\$fpr" ] || { echo "candle arch setup: failed to read GPG key fingerprint" >&2; exit 1; }
pacman-key --add "\$key_tmp"
pacman-key --lsign-key "\$fpr"
if ! grep -Eq '^\[candle\]' /etc/pacman.conf; then
  cat >> /etc/pacman.conf <<'REPO'

[candle]
SigLevel = Required DatabaseOptional
Server = ${pkg_base_url}/arch/\$arch
REPO
fi
pacman -Sy
EOF
chmod 0755 "${repo_root}/arch/setup.sh"

if [ "$stage_only" -eq 1 ]; then
  for arch in x86_64 aarch64; do
    build_arch_repo_db "${repo_root}/arch/${arch}"
  done
  echo "staged APT, RPM, and Arch repository assets for candle-harness ${version} in ${repo_root}"
  exit 0
fi

# Import the GPG release signing key into an isolated ephemeral keyring.
gnupg_home="$(mktemp -d)"
chmod 0700 "$gnupg_home"
export GNUPGHOME="$gnupg_home"

printf 'allow-loopback-pinentry\n' > "${gnupg_home}/gpg-agent.conf"
{
  printf 'batch\n'
  printf 'yes\n'
  printf 'pinentry-mode loopback\n'
  if [ -n "${PKG_GPG_PASSPHRASE:-}" ]; then
    passfile="${work}/gpg-passphrase"
    (umask 077 && printf '%s' "$PKG_GPG_PASSPHRASE" > "$passfile")
    printf 'passphrase-file %s\n' "$passfile"
  fi
} > "${gnupg_home}/gpg.conf"
chmod 0600 "${gnupg_home}/gpg.conf" "${gnupg_home}/gpg-agent.conf"

if printf '%s' "$PKG_GPG_PRIVATE_KEY" | grep -q "BEGIN PGP PRIVATE KEY BLOCK"; then
  printf '%s\n' "$PKG_GPG_PRIVATE_KEY" | gpg --import
else
  printf '%s' "$PKG_GPG_PRIVATE_KEY" | base64 --decode | gpg --import
fi

key_fpr="$(gpg --list-secret-keys --with-colons | awk -F: '$1 == "fpr" {print $10; exit}')"
[ -n "$key_fpr" ] || { echo "publish-linux-repo.sh: no secret GPG key imported" >&2; exit 1; }

gpg_sign() {
  gpg --local-user "$key_fpr" "$@"
}

# Export public keys for APT (binary keyring + ASCII armor), RPM (ASCII armor), and Arch (ASCII armor).
gpg --export "$key_fpr" > "${repo_root}/apt/candle-archive-keyring.gpg"
gpg --armor --export "$key_fpr" > "${repo_root}/apt/gpg.key"
cp "${repo_root}/apt/gpg.key" "${repo_root}/rpm/RPM-GPG-KEY-candle"
cp "${repo_root}/apt/gpg.key" "${repo_root}/arch/candle-repo.asc"

# Generate and sign combined APT metadata across all products in pool/main.
# Scan without --arch (which filters by _<arch>.deb filename suffix and would skip -<arch>.deb),
# then filter stanzas by the actual Architecture control header.
(
  cd "${repo_root}/apt"
  dpkg-scanpackages --multiversion pool/main > "${work}/Packages.all"
  for arch in amd64 arm64; do
    awk -v RS='' -v ORS='\n\n' -v arch="$arch" \
      '$0 ~ "(^|\n)Architecture:[[:space:]]*(" arch "|all)([[:space:]]*$|\n)"' \
      "${work}/Packages.all" > "dists/stable/main/binary-${arch}/Packages"
    [ -s "dists/stable/main/binary-${arch}/Packages" ] \
      || { echo "publish-linux-repo.sh: no APT packages found for arch ${arch}" >&2; exit 1; }
    gzip -9nc "dists/stable/main/binary-${arch}/Packages" > "dists/stable/main/binary-${arch}/Packages.gz"
  done
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="Candle" \
    -o APT::FTPArchive::Release::Label="Candle" \
    -o APT::FTPArchive::Release::Suite="stable" \
    -o APT::FTPArchive::Release::Codename="stable" \
    -o APT::FTPArchive::Release::Architectures="amd64 arm64" \
    -o APT::FTPArchive::Release::Components="main" \
    release dists/stable > dists/stable/Release
)
gpg_sign --armor --detach-sign --output "${repo_root}/apt/dists/stable/Release.gpg" "${repo_root}/apt/dists/stable/Release"
gpg_sign --clearsign --output "${repo_root}/apt/dists/stable/InRelease" "${repo_root}/apt/dists/stable/Release"

# Sign new RPM package headers using RPM's native signing macro (compatible with RPM 4.x and RPM 6.0;
# gpg.conf handles batch + loopback passphrase), then regenerate and sign combined RPM metadata.
for rpm_arch in x86_64 aarch64; do
  rpmsign \
    --define "_gpg_path ${gnupg_home}" \
    --define "_gpg_name ${key_fpr}" \
    --define "_gpg_digest_algo sha256" \
    --define "_openpgp_sign gpg" \
    --define "_openpgp_sign_id ${key_fpr}" \
    --addsign "${repo_root}/rpm/${rpm_arch}/candle-harness-${version}-1.${rpm_arch}.rpm"
  createrepo_c --update "${repo_root}/rpm/${rpm_arch}"
  gpg_sign --armor --detach-sign --output "${repo_root}/rpm/${rpm_arch}/repodata/repomd.xml.asc" "${repo_root}/rpm/${rpm_arch}/repodata/repomd.xml"
done

# Sign Arch packages (binary detached .sig required by pacman/libalpm), then regenerate and sign combined DBs.
for arch in x86_64 aarch64; do
  arch_dir="${repo_root}/arch/${arch}"
  new_pkg="${arch_dir}/candle-harness-${version}-1-${arch}.pkg.tar.zst"
  gpg_sign --no-armor --detach-sign --output "${new_pkg}.sig" "${new_pkg}"
  for existing_pkg in "${arch_dir}"/*.pkg.tar.zst; do
    [ -f "$existing_pkg" ] || continue
    if [ ! -f "${existing_pkg}.sig" ]; then
      gpg_sign --no-armor --detach-sign --output "${existing_pkg}.sig" "${existing_pkg}"
    fi
  done
  build_arch_repo_db "$arch_dir"
  gpg_sign --no-armor --detach-sign --output "${arch_dir}/candle.db.tar.gz.sig" "${arch_dir}/candle.db.tar.gz"
  cp "${arch_dir}/candle.db.tar.gz.sig" "${arch_dir}/candle.db.sig"
  gpg_sign --no-armor --detach-sign --output "${arch_dir}/candle.files.tar.gz.sig" "${arch_dir}/candle.files.tar.gz"
  cp "${arch_dir}/candle.files.tar.gz.sig" "${arch_dir}/candle.files.sig"
done

# Sync static APT, RPM, and Arch trees to the remote bucket (never --delete so older versions/siblings stay live).
aws s3 sync "${repo_root}/apt/" "s3://${PKG_R2_BUCKET}/apt/" --endpoint-url "$PKG_R2_ENDPOINT"
aws s3 sync "${repo_root}/rpm/" "s3://${PKG_R2_BUCKET}/rpm/" --endpoint-url "$PKG_R2_ENDPOINT"
aws s3 sync "${repo_root}/arch/" "s3://${PKG_R2_BUCKET}/arch/" --endpoint-url "$PKG_R2_ENDPOINT"
echo "published static APT, RPM, and Arch repositories for candle-harness ${version} to s3://${PKG_R2_BUCKET}"
