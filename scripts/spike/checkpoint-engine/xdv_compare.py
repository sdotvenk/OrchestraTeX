import sys, struct
def bops(path):
    d = open(path,'rb').read()
    i = len(d)-1
    while d[i] == 223: i -= 1
    q = struct.unpack('>I', d[i-4:i])[0]
    assert d[q] == 248, 'no post'
    p = struct.unpack('>i', d[q+1:q+5])[0]
    offs = []
    while p != -1:
        offs.append(p); p = struct.unpack('>i', d[p+41:p+45])[0]
    return d, offs[::-1]
def first_diff(a, b):
    n = min(len(a), len(b))
    for i in range(n):
        if a[i] != b[i]: return i
    return n if len(a) != len(b) else None
def page_of(offs, pos):
    k = 0
    for j, o in enumerate(offs):
        if o <= pos: k = j + 1
    return k
if __name__ == '__main__':
    a, ao = bops(sys.argv[1]); b, bo = bops(sys.argv[2])
    start = ao[0]
    print('pages', len(ao), len(bo), 'first page offset', start)
    d = first_diff(a[start:], b[start:])
    print('first differing page', None if d is None else page_of(ao, start + d))
