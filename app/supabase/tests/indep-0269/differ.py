# Which fields differ between two traces: story by story, line by line; for a row of a table only its changed fields.
import json, sys
from itertools import zip_longest


def read(path):
    stories = {}
    for line in open(path, encoding='utf-8'):
        story, _, rest = line.rstrip('\n').partition(' ')
        stories.setdefault(story, []).append(rest)
    return stories


def row(line):
    try:
        return json.loads(line[line.index('{'):]) if line and '{' in line else None
    except ValueError:
        return None


old, new = read(sys.argv[1]), read(sys.argv[2])
seen = {}
for story in sorted(set(old) | set(new)):
    for a, b in zip_longest(old.get(story, []), new.get(story, [])):
        if a == b:
            continue
        x, y = row(a), row(b)
        if x is not None and y is not None and a.split()[0] == b.split()[0]:
            what = [f'{a.split()[0]}.{k}: {x.get(k)} -> {y.get(k)}' for k in sorted(set(x) | set(y)) if x.get(k) != y.get(k)]
        else:
            what = [f'line: {str(a)[:160]} -> {str(b)[:160]}']
        for w in what:
            seen.setdefault((story, w), 0)
            seen[(story, w)] += 1
for (story, w), n in list(seen.items())[:200]:
    print('differs', story, f'x{n}', w)
