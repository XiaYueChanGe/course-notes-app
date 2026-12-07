export default function PageLoading({ label = "正在读取浏览器本地数据…" }: { label?: string }) {
  return (
    <div className="card loading-state" role="status">
      <span className="tag tag-quiet">加载中</span>
      <p className="sub">{label}</p>
    </div>
  );
}
