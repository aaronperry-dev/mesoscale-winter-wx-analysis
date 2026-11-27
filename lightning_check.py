"""Check the lightning production index against GOES GLM flashes for an archived HRRR case.  Not used by the site or the build: run it by hand to see how the index scores.

    pip install netCDF4
    python3 lightning_check.py 20220129 06 12,13,14,15,16,17,18,19,20,21      # case date, HRRR cycle hour, valid hours (UTC)

It downloads GLM-L2-LCFA flashes from the public noaa-goes16 bucket (every second 20 s file), builds the HRRR hours with the same code as the site, labels every 30 km block
that had a flash within 30 minutes of the valid time, and prints the area under the ROC curve (AUC; 0.5 is no skill) of the index and of each ingredient, plus hit and false-alarm rates.
index_py() below is a copy of ltgIdx() in app.js: keep the two in step.  GLM sees weak winter flashes poorly, so a block without a flash is not proof of none.
"""
import datetime
import os
import pickle
import re
import sys
import threading

import numpy as np
import requests
from concurrent.futures import ThreadPoolExecutor

import build

BUCKET = {"16": "noaa-goes16", "19": "noaa-goes19"}
LOCK = threading.Lock()


def list_keys(sat, y, doy, hh):
    keys, tok = [], None
    while True:
        u = f"https://{BUCKET[sat]}.s3.amazonaws.com/?list-type=2&prefix=GLM-L2-LCFA/{y}/{doy:03d}/{hh:02d}/"
        if tok:
            u += "&continuation-token=" + requests.utils.quote(tok)
        t = requests.get(u, timeout=60).text
        keys += re.findall(r"<Key>(.*?)</Key>", t)
        m = re.search(r"<NextContinuationToken>(.*?)</NextContinuationToken>", t)
        if not m:
            return keys
        tok = m.group(1)


def read_flashes(sat, key):
    import netCDF4
    b = requests.get(f"https://{BUCKET[sat]}.s3.amazonaws.com/{key}", timeout=60).content
    with LOCK:                                   # netCDF4 is not thread-safe
        ds = netCDF4.Dataset("glm.nc", memory=b)
        lat, lon = np.array(ds["flash_lat"][:]), np.array(ds["flash_lon"][:])
        off, t0 = np.array(ds["flash_time_offset_of_first_event"][:]), float(ds["product_time"][:])   # seconds since 2000-01-01 12:00 UTC
        ds.close()
    return np.c_[lat, lon, off + t0]


def get_flashes(sat, y, doy, hours, stride=2, box=(36, 48, -80, -62)):
    keys = []
    for hh in hours:
        keys += list_keys(sat, y, doy, hh)[::stride]
    with ThreadPoolExecutor(16) as ex:
        arrs = list(ex.map(lambda k: read_flashes(sat, k), keys))
    a = np.concatenate(arrs) if arrs else np.zeros((0, 3))
    m = (a[:, 0] >= box[0]) & (a[:, 0] <= box[1]) & (a[:, 1] >= box[2]) & (a[:, 1] <= box[3])
    return a[m]


def r01(x,lo,hi): return np.clip((x-lo)/(hi-lo),0,1)
def index_py(o):
    """Port of ltgIdx() in app.js."""
    lpi,scw,gfx,depth,refd,cape,dthe,uvv,ctt,lt=[o[k] for k in ('lt_lpi','lt_scw','lt_gfx','lt_depth','refmx263','mucape','dthe','maxuvv','ctt','ltng')]
    with np.errstate(invalid='ignore'):
        gate=np.where(np.isnan(refd),1,r01(refd,10,20))
        comps=[(0.22,r01(lpi,0.05,2)),(0.12,r01(gfx,0.02,0.5)),(0.08,r01(scw,0.02,0.2)),(0.08,r01(depth,1000,6000)),(0.14,r01(uvv,0.5,3)),(0.14,r01(refd,15,35)),(0.12,r01(cape,0,100)),(0.06,r01(-dthe,0,10)),(0.04,r01(5-ctt,0,27))]
        s=np.zeros_like(lpi); n=np.zeros_like(lpi)
        for w,v in comps:
            ok=~np.isnan(v); s+=np.where(ok,w*v,0); n+=np.where(ok,w,0)
        base=np.where(n>0,gate*s/np.maximum(n,1e-9),np.nan)
        light=np.where(np.isnan(lt),0,0.9*r01(lt,0.1,1))
    return 100*np.maximum(base,light)
def auc(score,lab):
    s=score[~np.isnan(score)]; l=lab[~np.isnan(score)]
    if l.sum()==0 or (~l).sum()==0: return np.nan
    order=np.argsort(s,kind='mergesort'); ranks=np.empty(len(s)); 
    # average ranks for ties
    ss=s[order]; r=np.arange(1,len(s)+1,dtype=float)
    i=0
    while i<len(ss):
        j=i
        while j+1<len(ss) and ss[j+1]==ss[i]: j+=1
        r[i:j+1]=(i+j)/2+1; i=j+1
    ranks[order]=r
    n1=l.sum(); n0=len(l)-n1
    return (ranks[l].sum()-n1*(n1+1)/2)/(n1*n0)
def blocks(a,B=10,fn=np.nanmax):
    ny,nx=a.shape; ny2,nx2=ny//B*B,nx//B*B
    x=a[:ny2,:nx2].reshape(ny2//B,B,nx2//B,B)
    with np.errstate(all='ignore'): return fn(x,axis=(1,3))


def run(case, cycle_hour, hours, sat="16"):
    y, mo, d = int(case[:4]), int(case[4:6]), int(case[6:8])
    doy = datetime.date(y, mo, d).timetuple().tm_yday
    cyc = datetime.datetime(y, mo, d, cycle_hour)
    _, big = build.windows()
    lam = build.Lambert()
    fl = get_flashes(sat, y, doy, hours)
    print("GLM flashes in the box:", len(fl))
    t_ref = datetime.datetime(2000, 1, 1, 12)
    ftimes = [t_ref + datetime.timedelta(seconds=float(s)) for s in fl[:, 2]]
    A, L, T = {}, [], []
    names = ["idx", "lt_lpi", "lt_gfx", "lt_scw", "lt_depth", "lt_vii", "refmx263", "refd263", "maxuvv", "mucape", "dthe", "ctt", "ltng"]
    for h in hours:
        valid = datetime.datetime(y, mo, d, h)
        fh = int((valid - cyc).total_seconds() // 3600)
        _, _, o, msg = build.process_hour("hrrr", cyc, fh, big)
        if o is None:
            print("hour", h, "failed:", msg)
            continue
        lo, hi = valid - datetime.timedelta(minutes=30), valid + datetime.timedelta(minutes=30)
        pts = fl[[lo <= t < hi for t in ftimes]]
        i, j = lam.ij(pts[:, 0], pts[:, 1]) if len(pts) else (np.array([]), np.array([]))
        ny, nx = o["qpf"].shape
        lab = np.zeros((ny, nx), bool)
        jj, ii = np.floor(j - big[0]).astype(int), np.floor(i - big[2]).astype(int)
        ok = (jj >= 0) & (jj < ny) & (ii >= 0) & (ii < nx)
        lab[jj[ok], ii[ok]] = True
        precip = blocks(o["qpf"]) >= 0.003
        o = dict(o)
        o["idx"] = index_py(o)
        o["dthe"], o["ctt"] = -o["dthe"], -o["ctt"]        # flipped so that larger always means more likely
        for n in names:
            A.setdefault(n, []).append(blocks(o[n])[precip])
        L.append((blocks(lab.astype(float)) > 0)[precip])
        T.append(blocks(o["t2m"], fn=np.nanmin)[precip])
        print("valid", h, "flashes in the window", int(ok.sum()))
    L, T = np.concatenate(L), np.concatenate(T)
    print(f"\n30 km blocks with precipitation: {len(L)}, with a flash: {int(L.sum())}, of those with 2 m temperature under 2 C: {int(L[T < 2].sum())}")
    for n in names:
        print(f"  {n:9s} AUC {auc(np.concatenate(A[n]), L):.3f}")
    a = np.concatenate(A["idx"])
    for th in (10, 25, 40):
        print(f"  index >= {th}: hit rate {np.mean(a[L] >= th):.2f}, share of no-flash blocks flagged {np.mean(a[~L] >= th):.3f}")


if __name__ == "__main__":
    run(sys.argv[1], int(sys.argv[2]), [int(x) for x in sys.argv[3].split(",")], sys.argv[4] if len(sys.argv) > 4 else "16")
