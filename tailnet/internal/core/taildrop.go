//go:build !android

package core

// Taildrop：收件暂存在 tsnet 的 Dir/files 下。
//
// Android 不引入：tailscale 在 Android 上不编译文件系统版 FileOps（fileops_fs.go 带
// !android 标签，官方 App 改用 SAF 并在启动后 SetFileOps），newFileOps 为 nil，
// 已登录时 Extension.Init → onChangeProfile 直接调用它，CosyeeTailnetStart 报空指针 panic。
// 不引入时 /files/* 端点在 Android 上返回 localapi 的错误，客户端本来也不用。
import _ "tailscale.com/feature/taildrop"
