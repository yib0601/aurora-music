#!/bin/sh
# 卸载钩子：只在**程序本体已经不在**时才删除启动命令。
#
# 不能用 `$1` 判：rpm 的 %postun 参数是「删除后剩余的同名包数」，升级时为 1、
# 真卸载为 0 —— 但 `rpm -U --replacepkgs` 同版本重装时也是 0，照样会误删。
# 更稳的判据是文件本身：rpm 先删包内文件、再跑 %postun，所以
#   升级 / 重装 → /opt 下的可执行文件仍在 → 保留软链
#   彻底卸载     → 文件已被删除         → 清掉软链
APP_NAME="Aurora-Music"

if [ ! -f "/opt/$APP_NAME/$APP_NAME" ]; then
    rm -f "/usr/local/bin/$APP_NAME"
    rm -f "/usr/local/bin/aurora-music"
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f /usr/share/icons/hicolor 2>/dev/null || true
fi
