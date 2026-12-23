#!/bin/bash
# Explicit, one-time authorization. No changes to the VPN itself.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd -- "$(dirname -- "$0")"
helper=/usr/local/libexec/rin-shade-vpn
rule=/etc/sudoers.d/rin-shade-vpn
if (( EUID == 0 )); then
    echo '请从普通用户终端执行本脚本。' >&2
    exit 1
fi
if [[ ${1:-} = --remove ]]; then
    sudo /usr/bin/rm -f -- "$rule" "$helper"
    sudo /usr/sbin/visudo -c
    sudo /usr/bin/test ! -e "$rule"
    test ! -e "$helper"
    exit
fi
test -x /usr/bin/wg-quick && test -x /usr/bin/wg || exit 1
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cp vpn.py "$tmp/helper"
printf '#%s ALL=(root) NOPASSWD: NOSETENV: %s\n' "$(id -u)" "$helper" > "$tmp/rule"
/usr/sbin/visudo -cf "$tmp/rule"
echo '将授权本账户免密开关 /etc/wireguard 中由 root 管理的线路，不会切换网络。'
sudo /usr/bin/bash -se -- "$tmp" "$rule" "$helper" <<'ROOT'
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
src=$1 rule=$2 helper=$3
for f in "$rule" "$helper"; do
    if [[ -e $f || -L $f ]]; then
        echo "拒绝覆盖已有文件 $f，请先核对原安装。" >&2
        exit 1
    fi
done
test -d /etc/wireguard
visudo -c >/dev/null
install -d -o root -g root -m 755 /usr/local/libexec
stage=$(mktemp /etc/sudoers.d/.rin-shade.XXXXXXXX)
trap 'rm -f -- "$stage" "$rule" "$helper"' EXIT
install -o root -g root -m 755 "$src/helper" "$helper"
install -o root -g root -m 440 "$src/rule" "$stage"
visudo -cf "$stage"
"$helper" list >/dev/null
mv -T "$stage" "$rule"
visudo -c >/dev/null
trap - EXIT
ROOT
sudo -kn -- "$helper" list
echo '授权已安装，重新下拉即可读取线路。撤销请运行 tools/install-vpn.sh --remove'
