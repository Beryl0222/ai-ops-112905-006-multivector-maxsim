# 交换约定

queries 多个查询，每个 q 为 [向量,正权重] 的列表。catalog 每项的 views 是物理向量身份，排除 disabled 中的身份。同一视角在一个商品中只计一次。没有有效视角的商品不参与。pages 提供数据时 row 为空代表已声明空，null payload 代表未读。每项 normBound 是 L2 上界。实际视角值 float32，允许按资料页的 scale 读有符号码。排名以总分降序，精确并列以 sku 升序。子向量内积并列以视角 ID 升序。可观察误差区间要覆盖真实数学分数。maxReads 只计读取过的新物理页，maxPinned 下的活动数值按实占元素计，单个交付物不计。
