# 解析服务的样例文件

都是本项目自己做的，内容是写样例时现编的，不含任何第三方文件或第三方内容
（设计 `docs/attachment-parser-design-2026-12-11.md` §6.5）。每个不超过 50 KB，`src/fixtures.test.ts` 检查大小；
解析出来的文本是 `src/__snapshots__/fixtures.test.ts.snap` 里的快照。

| 文件 | 从哪来 | 覆盖 |
|---|---|---|
| `sample.fodt` | 手写的 OpenDocument 平面文本 | 下面三个文件的源 |
| `sample.docx` | `sample.fodt` 用 LibreOffice 转 | 中文、段内换行、修订（插入与删除）、批注、隐藏文字、脚注、表格（合并单元格、一格多段、空格）、分页、页码字段 |
| `sample.pdf` | `sample.fodt` 用 LibreOffice 转 | 同上内容的两页 PDF，中文字体是嵌入的子集 |
| `sample.fods` | 手写的 OpenDocument 平面表格 | `sample.xlsx` 的源 |
| `sample.xlsx` | `sample.fods` 用 LibreOffice 转 | 中文、隐藏工作表、日期 / 日期时间 / 时间、公式、布尔、合并单元格、一格多行、空行、格内制表符 |
| `protected.fodt` | 手写 | 下面两个 PDF 的源 |
| `encrypted.pdf` | `protected.fodt` 转 PDF，设打开密码 | 要密码才能打开：`encrypted` |
| `owner-password.pdf` | `protected.fodt` 转 PDF，只设权限密码 | 不要密码就能打开：照常读 |

文件里的作者名只有 `tester`，文档属性里只有 LibreOffice 写的程序名与版本。

## 重做

用 LibreOffice（做这一批用的是 24.2）在本目录下：

```sh
export HOME="$(mktemp -d)"   # 一份干净的用户配置：不带本机的用户名
soffice --headless --convert-to docx sample.fodt
soffice --headless --convert-to pdf sample.fodt
soffice --headless --convert-to xlsx sample.fods
soffice --headless --outdir enc --convert-to 'pdf:writer_pdf_Export:{"EncryptFile":{"type":"boolean","value":"true"},"DocumentOpenPassword":{"type":"string","value":"open-me"}}' protected.fodt
soffice --headless --outdir own --convert-to 'pdf:writer_pdf_Export:{"RestrictPermissions":{"type":"boolean","value":"true"},"PermissionPassword":{"type":"string","value":"owner-only"}}' protected.fodt
mv enc/protected.pdf encrypted.pdf && mv own/protected.pdf owner-password.pdf && rmdir enc own
```

`sample.pdf` 的中文要本机有中文字体（做这一批用的是文泉驿正黑）。重做之后看一遍快照的差异再提交。
