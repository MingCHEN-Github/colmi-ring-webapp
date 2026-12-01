"""Independent exact-DEV1 plus linked-binding checks; no files are patched."""
from pathlib import Path
import argparse, hashlib, json, struct
from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_MODE_MCLASS, UC_HOOK_CODE
from unicorn.arm_const import *

DEFAULT_BUILD = Path(__file__).resolve().parent.parent if Path(__file__).resolve().parent.name == 'verification' else Path('/SSD_LLM/colmi-ring-webapp/docs/firmware/hope-imu-v1')
ARGS = argparse.ArgumentParser(description=__doc__)
ARGS.add_argument('--artifacts',type=Path,default=DEFAULT_BUILD)
ARGS.add_argument('--base',type=Path)
OPTIONS = ARGS.parse_args()
BUILD = OPTIONS.artifacts.resolve()
BASE = (OPTIONS.base or BUILD.parents[2]/'data_collection_test/HOPE_DEV1_oursigned.bin').read_bytes()
CANDIDATE = (BUILD/'HOPE_IMU1.unsigned.bin').read_bytes()
CANDIDATE_SHA = 'ba9c8900220191799d41468e683416257daf12ac3d67d4edf13af7ea6b1f53db'
assert hashlib.sha256(CANDIDATE).hexdigest() == CANDIDATE_SHA
MANIFEST = json.loads((BUILD/'HOPE_IMU1.manifest.json').read_text())
assert MANIFEST['sha256'] == CANDIDATE_SHA
SYMS = json.loads((BUILD/'hope_imu.symbols.json').read_text())
SPEC = json.loads((BUILD/'hope_imu.spec.json').read_text())
SENT = 0xf0000
STACK = 0x2003ff00
RUNTIME = 0x2001324c
BROKER = 0x200156fd
SELECTOR = 0x200122df
REGS = [UC_ARM_REG_R0,UC_ARM_REG_R1,UC_ARM_REG_R2,UC_ARM_REG_R3]
SAVED = [UC_ARM_REG_R4,UC_ARM_REG_R5,UC_ARM_REG_R6,UC_ARM_REG_R7,UC_ARM_REG_R8,UC_ARM_REG_R9,UC_ARM_REG_R10,UC_ARM_REG_R11]

class Machine:
    def __init__(self):
        assert hashlib.sha256(BASE).hexdigest() == SPEC['base_sha256']
        self.u=Uc(UC_ARCH_ARM,UC_MODE_THUMB|UC_MODE_MCLASS)
        self.u.mem_map(0,0x100000)
        self.u.mem_map(0x20000000,0x50000)
        self.u.mem_write(0xffb0,CANDIDATE)
        self.hooks={}
        self.calls=[]
        self.regs={0x0f:0x6c,0x09:4,0x0a:6,0x10:0x4c,0x11:0}
        self.now=1000
        self.fifo=[]
        for patch in SPEC['patches']:
            va=int(patch['va'],0)
            if 'expect' in patch:
                expected=bytes.fromhex(patch['expect'])
                assert BASE[va-0xffb0:va-0xffb0+len(expected)] == expected
                data=bytes.fromhex(patch['new'])
            else:
                assert BASE[va-0xffb0:va-0xffb0+patch['length']] == bytes([patch['expect_fill']])*patch['length']
                data=(BUILD/patch['new_file']).read_bytes()
                assert hashlib.sha256(data).hexdigest()==patch['new_sha256']
                data=data.ljust(patch['length'],bytes([patch['pad_byte']]))
            assert bytes(self.u.mem_read(va,len(data))) == data
        self.u.mem_write(SENT,b'\xfe\xe7')
        self.u.hook_add(UC_HOOK_CODE,self.dispatch)
    def ret(self,value=0):
        self.u.reg_write(UC_ARM_REG_R0,value & 0xffffffff)
        self.u.reg_write(UC_ARM_REG_PC,self.u.reg_read(UC_ARM_REG_LR))
    def dispatch(self,u,addr,size,_):
        if addr==SENT:
            u.emu_stop();return
        if addr in self.hooks:
            self.hooks[addr](self)
    def run(self,name,args=()):
        for i,reg in enumerate(SAVED):self.u.reg_write(reg,0x44000000+i)
        self.u.reg_write(UC_ARM_REG_SP,STACK)
        self.u.reg_write(UC_ARM_REG_LR,SENT|1)
        self.u.reg_write(UC_ARM_REG_XPSR,1<<24)
        for reg,value in zip(REGS,args):self.u.reg_write(reg,value)
        self.u.emu_start((SYMS[name] if isinstance(name,str) else name)|1,0,count=300000)
        assert self.u.reg_read(UC_ARM_REG_PC)==SENT,(name,hex(self.u.reg_read(UC_ARM_REG_PC)))
        assert self.u.reg_read(UC_ARM_REG_SP)==STACK,(name,'stack imbalance')
        for i,reg in enumerate(SAVED):assert self.u.reg_read(reg)==0x44000000+i,(name,'callee-saved register',reg)
        return self.u.reg_read(UC_ARM_REG_R0)
    def mock_sensor(self):
        def read(m):
            addr,reg,ptr,count=[m.u.reg_read(r) for r in REGS]
            assert addr==0x6a
            m.calls.append(('read',reg,count))
            if reg==0x78 and count==7:
                assert m.fifo
                value=m.fifo.pop(0)
            elif reg==0x3a and count==2:
                value=struct.pack('<H',len(m.fifo))
            else:
                value=bytes(m.regs.get(reg+i,0) for i in range(count))
            m.u.mem_write(ptr,value)
            m.ret(0)
        def write(m):
            addr,reg,ptr,count=[m.u.reg_read(r) for r in REGS]
            assert addr==0x6a and count==1
            value=bytes(m.u.mem_read(ptr,1))[0]
            m.calls.append(('write',reg,value));m.regs[reg]=value;m.ret(0)
        self.hooks[0x2d540]=read;self.hooks[0x2d580]=write
        self.hooks[0x5604c]=lambda m:m.ret(m.now)

checks=[]
def check(name,fn):
    fn();checks.append(name)

def inactive():
    m=Machine();pattern=bytes((i*37+11)&255 for i in range(492));m.u.mem_write(RUNTIME,pattern)
    m.u.mem_write(SELECTOR,b'\x63')
    m.hooks[0x2da1c]=lambda m:(m.calls.append('legacy'),m.ret())
    m.run('hope_main')
    assert m.calls==['legacy'] and bytes(m.u.mem_read(RUNTIME,492))==pattern
    assert bytes(m.u.mem_read(BROKER,1))==b'\x00'
check('inactive legacy worker preserves all borrowed RAM',inactive)

def busy():
    m=Machine();pattern=b'\xa5'*492;m.u.mem_write(RUNTIME,pattern);m.u.mem_write(SELECTOR,b'\x64');m.u.mem_write(BROKER,b'\x04')
    m.run('hope_main')
    assert bytes(m.u.mem_read(RUNTIME,492))==pattern and bytes(m.u.mem_read(BROKER,1))==b'\x04'
check('pending vendor work blocks acquisition without buffer access',busy)

def flag():
    m=Machine();m.u.mem_write(BROKER,b'\x0a');m.run('hope_gyro_flag_store')
    assert bytes(m.u.mem_read(BROKER,1))==b'\x0b'
check('stock gyro flag store preserves owner and nested busy bits',flag)

def guard(name,continuation,pushed,expected_r4=None):
    m=Machine()
    def resume(m):
        if expected_r4 is not None:assert m.u.reg_read(UC_ARM_REG_R4)==expected_r4
        values=struct.unpack('<'+'I'*len(pushed),bytes(m.u.mem_read(m.u.reg_read(UC_ARM_REG_SP),4*len(pushed))))
        for reg,value in zip(pushed[:-1],values[:-1]):m.u.reg_write(reg,value)
        m.u.reg_write(UC_ARM_REG_SP,m.u.reg_read(UC_ARM_REG_SP)+4*len(pushed))
        m.calls.append('original');m.u.reg_write(UC_ARM_REG_PC,values[-1])
    m.hooks[continuation]=resume;m.run(name)
    assert m.calls==['original'] and bytes(m.u.mem_read(BROKER,1))==b'\x00'
    m.calls.clear();m.u.mem_write(BROKER,b'\x02');m.run(name)
    assert m.calls==[] and bytes(m.u.mem_read(BROKER,1))==b'\x02'
check('FIFO prologue trampoline and owner guard',lambda:guard('hope_guard_fifo',0x2d754,[UC_ARM_REG_R4,UC_ARM_REG_R5,UC_ARM_REG_R6,UC_ARM_REG_R7,UC_ARM_REG_R8,UC_ARM_REG_LR]))
check('gesture-start relocated literal and owner guard',lambda:guard('hope_guard_gesture_start',0x2dd6c,[UC_ARM_REG_R3,UC_ARM_REG_R4,UC_ARM_REG_R5,UC_ARM_REG_LR],0x2001304e))
check('gesture-resume prologue and owner guard',lambda:guard('hope_guard_gesture_resume',0x2ddc4,[UC_ARM_REG_R3,UC_ARM_REG_R4,UC_ARM_REG_R5,UC_ARM_REG_LR]))

def wrong_sensor():
    m=Machine();m.mock_sensor();m.regs[0x0f]=0x44;pattern=b'\xc3'*492;m.u.mem_write(RUNTIME,pattern);m.u.mem_write(SELECTOR,b'\x64')
    m.run('hope_main')
    assert bytes(m.u.mem_read(RUNTIME,492))==pattern
    assert bytes(m.u.mem_read(BROKER,1))==b'\x00' and bytes(m.u.mem_read(SELECTOR,1))==b'\x00'
    assert not any(x[0]=='write' for x in m.calls)
check('unsupported sensor fails closed without touching borrowed data',wrong_sensor)

def start_stop():
    m=Machine();m.mock_sensor();before=dict(m.regs);m.u.mem_write(SELECTOR,b'\x64');m.run('hope_main')
    assert bytes(m.u.mem_read(BROKER,1))==b'\x02'
    assert m.regs[0x11]==0x4c and m.regs[0x09]==0x44
    m.u.mem_write(SELECTOR,b'\x00');m.run('hope_main')
    assert bytes(m.u.mem_read(BROKER,1))==b'\x00'
    for reg,value in before.items():assert m.regs[reg]==value,(hex(reg),m.regs[reg],value)
check('real binding starts then restores snapshot before releasing owner',start_stop)

def fill(fail_at=0):
    m=Machine();calls=[]
    def write(m):
        area,offset,ptr,count=[m.u.reg_read(r) for r in REGS]
        calls.append((area,offset,ptr,count));assert ptr==0x10020 and count==256
        assert bytes(m.u.mem_read(ptr,count))==b'\xff'*count
        m.ret(-5 if fail_at==len(calls) else 0)
    m.hooks[0x5a544]=write
    result=m.run('hope_flash_ff_write',[0x20008000,0x4000,0x7d80c,4096])
    assert len(calls)==(fail_at or 16)
    assert [c[1] for c in calls]==[0x4000+i*256 for i in range(len(calls))]
    assert result==(0xfffffffb if fail_at else 0)
check('old FF fill writes exactly4096 preserved FF bytes',lambda:fill())
check('old FF fill stops on first backend error',lambda:fill(3))

def control(m,selector):
    packet=bytes([0xc9,selector]+[0]*13+[(0xc9+selector)&255])
    m.u.mem_write(0x2003f000,packet)
    m.hooks[0x2b718]=lambda m:m.ret()
    m.run(0x2824c,[0x2003f000,0,0])

def legacy_control():
    m=Machine();pattern=b'\xab'*492;m.u.mem_write(RUNTIME,pattern)
    control(m,99)
    assert bytes(m.u.mem_read(SELECTOR,1))==b'\x63'
    control(m,99)
    assert bytes(m.u.mem_read(SELECTOR,1))==b'\x00'
    assert bytes(m.u.mem_read(RUNTIME,492))==pattern
    assert bytes(m.u.mem_read(BROKER,1))==b'\x00'
check('actual dispatcher retains idle legacy C963 toggle without RAM takeover',legacy_control)

def queued(m):
    read,write=struct.unpack('<HH',bytes(m.u.mem_read(0x20012306,4)))
    assert read==0
    return [bytes(m.u.mem_read(0x2001230a+i*16,16)) for i in range(write)]

def fifo_word(sensor,slot,data):
    tag=(sensor<<3)|(slot<<1)
    tag|=tag.bit_count()&1
    return bytes([tag])+data

def sample_slot(m,ticks):
    m.fifo.extend([
        fifo_word(4,0,struct.pack('<IBB',ticks,0,0x44)),
        fifo_word(1,0,struct.pack('<hhh',0,0,0)),
        fifo_word(2,0,struct.pack('<hhh',0,0,4096)),
    ])
    m.now+=1;m.run('hope_main')

def restart_control():
    m=Machine();m.mock_sensor();m.u.mem_write(0x200122fe,b'\x01')
    m.hooks[0x297bc]=lambda m:m.ret()
    control(m,0);control(m,100);m.run('hope_main')
    m.now+=200;m.run('hope_main')
    sample_slot(m,10000)
    old=queued(m)
    assert [frame[0] for frame in old]==[0xd1,0xd0,0xd0]
    assert struct.unpack_from('<I',old[1],2)[0]==0
    control(m,0);control(m,100)  # deliberately no main poll between commands
    for _ in range(3):m.now+=1;m.run('hope_main')
    m.now+=200;m.run('hope_main')
    new=queued(m)
    assert len([frame for frame in new if frame[0]==0xd1])==2,'rapid stop/start lost its stop edge or new session metadata'
    sample_slot(m,20000)
    new=queued(m)
    assert [frame[0] for frame in new]==[0xd1,0xd0,0xd0,0xd1,0xd0,0xd0]
    assert struct.unpack_from('<I',new[4],2)[0]==0,'new session sequence was not reset'
check('actual rapid C900/C964 creates fresh D1 session and resets sequence',restart_control)

report={'base_sha256':SPEC['base_sha256'],'candidate_sha256':CANDIDATE_SHA,'candidate_size_bytes':len(CANDIDATE),'blob_sha256':hashlib.sha256((BUILD/'hope_imu.bin').read_bytes()).hexdigest(),'checks':checks,'count':len(checks),'limits':['CPU emulator with mocked I2C, clock and flash backend; not physical validation.','Original vendor function bodies are intercepted at verified continuation sites for trampoline ABI tests.','The actual unsigned candidate is loaded and all installed patch bytes are checked against the spec and original DEV1.']}
output = BUILD/'verification/binding-emulation.json' if Path(__file__).resolve().parent.name == 'verification' else Path('/tmp/hope-imu-integration/binding-emulation.json')
output.write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps(report,indent=2))
