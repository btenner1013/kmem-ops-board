"""Bounded standard-library decoding of KNQA's non-transparent GIF89a profile."""
from io import BytesIO
import struct

def require(ok):
    if not ok:raise ValueError("unsupported or invalid KNQA GIF")

def pixels(payload,bits,count,colors):
    require(2<=bits<=8)
    reset=1<<bits
    dictionary=[bytes([i]) for i in range(reset)]+[b'']*(4096-reset)
    width=bits+1;nextcode=reset+2;prior=None
    index=cache=bitsleft=0
    out=bytearray()
    while True:
        while bitsleft<width:
            if index>=len(payload): raise ValueError("truncated LZW")
            cache |= payload[index]<<bitsleft;index+=1;bitsleft+=8
        token=cache&((1<<width)-1)
        cache>>=width;bitsleft-=width
        if token==reset:
            width=bits+1;nextcode=reset+2;prior=b''
            continue
        if token==reset+1:
            require(len(out)==count and index==len(payload) and max(out)<colors)
            return out
        if prior is None or token>nextcode or (token==nextcode and not prior):
            raise ValueError("invalid LZW code")
        run=prior+prior[:1] if token==nextcode else dictionary[token]
        out.extend(run)
        if len(out)>count: raise ValueError("oversized frame")
        if prior and nextcode<4096:
            dictionary[nextcode]=prior+run[:1]
            nextcode+=1
            if nextcode==1<<width and width<12: width+=1
        prior=run

def final_pixels(data):
    require(isinstance(data,bytes) and 1000<=len(data)<=4*1024*1024)
    stream=BytesIO(data)
    def take(n):
        val=stream.read(n); require(len(val)==n);return val
    def blocks():
        result=bytearray()
        while n:=take(1)[0]: result.extend(take(n))
        return result
    require(take(6)==b'GIF89a')
    width,height,flags,bg,_=struct.unpack('<HHBBB',take(7))
    require((width,height)==(600,550) and flags&128)
    colors=2<<(flags&7)
    require(bg<colors)
    palette=take(colors*3)
    rows=[bytearray(260) for _ in range(24)]
    loop=False;control=None;frames=0
    while True:
        marker=take(1)
        if marker==b';':
            require(frames==10 and not control and not stream.read(1))
            break
        if marker==b'!':
            ext=take(1)
            if ext==b'\xff':
                require(not loop and not frames and take(11+6)==b'\x0bNETSCAPE2.0\x03\x01\0\0\0')
                loop=True
            elif ext==b'\xf9':
                require(not control and take(1)==b'\x04')
                flags,delay,key=struct.unpack('<BHB',take(4))
                require(flags==4 and take(1)==b'\0' and delay>0)
                control=delay
            elif ext==b'\xfe':blocks()
            else:raise ValueError("unsupported extension")
            continue
        require(marker==b',' and loop and control and frames<10)
        x,y,w,h,flags=struct.unpack('<4HB',take(9))
        require(w*h>0 and x+w<=width and y+h<=height and flags in (0,64))
        require(frames or (w,h)==(600,550))
        bits=take(1)[0]
        indices=pixels(blocks(),bits,w*h,colors)
        order=range(h) if not flags else [j for start,step in ((0,8),(4,8),(2,4),(1,2)) for j in range(start,h,step)]
        x1=max(x,340)
        if x+w>x1:
            for pos,j in enumerate(order):
                if j+y>=526:
                    rows[j+y-526][x1-340:x+w-340]=indices[pos*w+x1-x:pos*w+w]
        frames+=1;control=None
    return b''.join(palette[3*i:3*i+3] for row in rows for i in row)
