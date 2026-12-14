function checksum(id){
 let n=2166136261
 for(const c of 'dian-du-v1/'+id)n=Math.imul(n^c.charCodeAt(0),16777619)
 return (n>>>0).toString(16).padStart(8,'0').toUpperCase()
}
function valid(code){
 const m=/^DD-([A-F0-9]{16})-([A-F0-9]{8})$/.exec(code.trim().toUpperCase())
 return !!m&&checksum(m[1])===m[2]
}
// CLI
import {randomBytes} from 'node:crypto'
const count=Number(process.argv[2]??1)
if(!Number.isInteger(count)||count<1||count>100000)throw Error('数量请填 1 到 100000 的整数')
for(let i=0;i<count;i++){
 const id=randomBytes(8).toString('hex').toUpperCase()
 console.log('DD-'+id+'-'+checksum(id))
}
