"""Evidence only. KNQA scan-minute detection for the reviewed loop format."""
from datetime import datetime,timedelta
from functools import lru_cache
import base64,json,zlib
from knqa_frames import final_pixels
from knqa_glyphs import DATA
RASTERS={k:bytes.fromhex(v) for k,v in json.loads(zlib.decompress(base64.b85decode(DATA))).items()}
STARTS=(5,12,23,30,41,48,55,62,74,81,92,99,144,151,162,169)
def cell(a,x,w=7):return b''.join(a[260*y+x:260*y+x+w] for y in range(8,17))

def distance(a,b):
    if len(a)!=len(b):raise ValueError('bounds')
    delta=[abs(x-y) for x,y in zip(a,b)]
    return max(delta),(sum(x*x for x in delta)/len(delta))**0.5

@lru_cache(maxsize=1024)
def digit(glyph):
    ok=set()
    for d in '0123456789':
        rasters=RASTERS[d]
        for i in range(0,len(rasters),63):
            peak,rms=distance(glyph,rasters[i:i+63])
            if peak<=44 and rms<=18:
                ok.add(d)
                break
    if len(ok)!=1:raise ValueError('unrecognized or ambiguous digit')
    return ok.pop()

def parse(rgb):
    if len(rgb)!=260*24*3 or any(max(rgb[i:i+3])-min(rgb[i:i+3])>24 for i in range(0,len(rgb),3)):
        raise ValueError('label color')
    gray=rgb[::3]
    zones=[]
    for offset,zone in ((0,'CST'),(1,'CDT'),(0,'CDT2')):
        marks=b''.join(cell(gray,x-offset,w) for x,w in [(19,4),(37,4),(88,4),(110,34),(159,3),(181,71)])
        peak,rms=distance(marks,RASTERS[zone])
        if peak<=48 and rms<=16:zones.append((offset,zone!='CST'))
    if len(zones)!=1:raise ValueError('unknown or uncertain label')
    offset,is_daylight=zones[0]
    text=''.join(digit(cell(gray,x-offset)) for x in STARTS)
    dt=datetime.strptime(text[:12],'%m%d%Y%H%M')
    if dt.year<2007 or dt.strftime('%m%d%Y%H%M')!=text[:12]:raise ValueError('calendar')
    # Contemporary US Central daylight time boundaries, expressed directly in UTC.
    march=datetime(dt.year,3,8,8);nov=datetime(dt.year,11,1,7)
    daylight=march+timedelta(days=(6-march.weekday())%7)<=dt<nov+timedelta(days=(6-nov.weekday())%7)
    if is_daylight!=daylight or (dt-timedelta(hours=6-is_daylight)).strftime('%H%M')!=text[12:]:
        raise ValueError('local time confirmation')
    return dt.strftime('%Y-%m-%dT%H:%M:00Z')

def scan_utc(data:bytes)->str|None:
    try:
        return parse(final_pixels(data))
    except (ValueError,OverflowError,IndexError,TypeError):
        return None
