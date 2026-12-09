# Shellmark

Shellmark keeps your shell commands one click away in VS Code. Save a command or a series of commands, run it from its page or from any folder in the Explorer, and let it run on a schedule. When a run finishes, Shellmark can show a notification or play a sound.

It works in VS Code and VS Code Insiders on Windows, macOS and Linux. Both editors share one list.

## Features

- A list of saved commands in the side bar, and a page in the editor for each one, with its last output. New commands go to the end of the list. Drag a command to move it, or use Move Up and Move Down in its context menu.
- One command or several lines, run in one shell session. A run stops at the first line that fails.
- Run a command from its page, on a schedule, or in any folder with Run Saved Command Here... in the Explorer's context menu.
- Schedules: every N minutes or hours, or at a time on chosen days. They run while an editor is open, and only once even when several windows are open.
- When a run finishes: a VS Code notification, a system notification or a sound, chosen separately for success and failure.
- Windows PowerShell, PowerShell 7 and Command Prompt on Windows. sh, bash, zsh and PowerShell 7 on macOS and Linux.

## Requirements

VS Code or VS Code Insiders 1.149 or newer. PowerShell 7, bash and zsh must be installed to use them. System notifications on Linux need `notify-send`, and sounds need `paplay`, `pw-play` or `aplay`.

## Install

```
code --install-extension shellmark-0.4.0.vsix
code-insiders --install-extension shellmark-0.4.0.vsix
```

## Quick start

1. Click the Shellmark icon in the Activity Bar, then the + button to create a command.
2. Type a title and the commands, one per line, and click Save.
3. Click Run. The output appears under the commands, in Last run.
4. To run it on a schedule, turn on the switch next to Schedule and choose when. To run it in a folder, right-click the folder in the Explorer and choose Run Saved Command Here...

## Things to know

- Commands are stored as plain text in `.shellmark` in your home folder. Keep passwords and tokens out of them. Anyone who can edit that folder can run commands as you.
- Schedules run only while a VS Code window is open.
- Run and schedules close the input of a command, so a command that asks a question fails at once. Run Saved Command Here opens a terminal where you can answer.
- A command cannot continue on the next line. Write each command on one line.
- In Restricted Mode, Run Saved Command Here is not available.

## Platform support

Windows is tested: unit tests, and integration tests in VS Code 1.149 and VS Code Insiders. The shell and process behavior on Linux is tested in Debian under WSL. macOS has not been tested by hand, and whether notifications appear and sounds are heard on macOS and Linux is not verified.

## License

Shellmark is released under the MIT License. The text is in the [LICENSE](LICENSE) file.
