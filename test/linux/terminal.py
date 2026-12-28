# stdin and stdout of a program on a terminal: terminal.py ROWS COLS COMMAND...
import fcntl, os, pty, select, struct, sys, termios
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[3], sys.argv[3:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', int(sys.argv[1]), int(sys.argv[2]), 0, 0))
sources = [0, fd]
while True:
    for s in select.select(sources, [], [])[0]:
        try: d = os.read(s, 65536)
        except OSError: d = b''
        if s == fd:
            if not d: sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
            os.write(1, d)
        elif d: os.write(fd, d)
        else: sources.remove(s)
