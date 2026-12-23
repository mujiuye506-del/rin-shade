#!/bin/bash
# Run as the desktop user. Never grant access to keyboards or the input group.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
(( EUID != 0 )) || { echo '请用普通用户运行，不要在命令前加 sudo'; exit 1; }
uid=$(id -u)
device=/dev/input/by-path/platform-AMDI0010:00-event-mouse
node=$(readlink -e "$device")
name='ASCF120C:00 2808:0353 Touchpad'
[[ "$node" =~ ^/dev/input/event[0-9]+$ && -c "$node" ]]
[[ $(cat "/sys/class/input/${node##*/}/device/name") == "$name" ]]
props=$(udevadm info -q property --name="$node")
for key in ID_INPUT_TOUCHPAD=1 ID_INPUT_TOUCHPAD_INTEGRATION=internal ID_PATH=platform-AMDI0010:00; do
    grep -qxF "$key" <<<"$props"
done
if grep -qxF ID_INPUT_KEYBOARD=1 <<<"$props"; then exit 1; fi
rule=/etc/udev/rules.d/99-rin-shade-tap-$uid.rules
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp"' EXIT
file=$tmp/touchpad.rules
cat > "$file" <<RULE
ACTION=="add", SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_TOUCHPAD}=="1", ENV{ID_INPUT_KEYBOARD}!="1", ENV{ID_INPUT_TOUCHPAD_INTEGRATION}=="internal", ENV{ID_PATH}=="platform-AMDI0010:00", ATTRS{name}=="$name", RUN+="/usr/bin/setfacl -m u:$uid:r-- \$devnode"
RULE
udevadm verify "$file"
echo "设备已核对  $name ($node)"
case ${1:-} in
    --check) exit 0 ;;
    --remove)
        sudo cmp "$file" "$rule"
        sudo unlink "$rule"
        sudo udevadm control --reload-rules
        sudo setfacl -x "u:$uid" "$node"
        sudo test ! -e "$rule"
        [[ ! -r "$node" ]]
        echo '已撤销只读访问。'
        ;;
    '')
        /usr/bin/python3 -I -c 'import evdev'
        if sudo test -e "$rule"; then
            sudo cmp "$file" "$rule"
        else
            if getfacl -cpn "$node" | grep -q "^user:$uid:"; then
                echo '已有独立 ACL，保留原权限。'
                exit 1
            fi
            sudo install -o root -g root -m 644 "$file" "$rule"
        fi
        sudo udevadm control --reload-rules
        [[ $(readlink -e "$device") == "$node" ]]
        sudo setfacl -m "u:$uid:r--" "$node"
        sudo cmp "$file" "$rule"
        getfacl -cpn "$node" | grep -x "user:$uid:r--"
        [[ -r "$node" && ! -w "$node" ]]
        echo '内置触控板只读授权完成。'
        ;;
    *) exit 2 ;;
esac
